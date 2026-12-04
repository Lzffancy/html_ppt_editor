#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
HTML PPT 编辑器 · 本地协同服务

职责只有四件事，都跑在 127.0.0.1，不对外暴露：
  1. 把 index.html 和 demo 静态目录喂给浏览器
  2. 读写 deck（HTML）——这是唯一可信源
  3. 监听 deck 文件变化，跑静态检查，把结果写进 logs/*.jsonl
  4. 接收前端生成的「修改任务」，落到 tasks/ 目录给模型消费

用法：
    python server.py                 # 用 demo/deck.html
    python server.py path/to/x.html  # 指定文件

依赖：无。只用标准库。
"""

import json
import os
import re
import sys
import threading
import time
import webbrowser
from datetime import datetime
from html.parser import HTMLParser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parent
DECK = ROOT / "demo" / "deck.html"
TASKS_DIR = ROOT / "tasks"
LOGS_DIR = ROOT / "logs"
HOST, PORT = "127.0.0.1", 8765
DEFAULT_SIZE = (1280, 720)

# 被编辑文件所在的目录，通过 /__deck/ 前缀对外提供
# 这样无论文件在项目内还是项目外，同级的图片、_files 目录都能被浏览器加载
ASSET_PREFIX = "/__deck/"


# ---------------------------------------------------------------- 静态检查

class _Scanner(HTMLParser):
    """收集做静态检查需要的最小结构信息。

    只关心三件事：一页的边界、页面里有哪些文字及其字号、图片有没有 alt。
    不做通用 DOM 树重建——那需要引入第三方库，而这里的目标是零依赖。
    """

    VOID = {"img", "br", "hr", "input", "meta", "link", "source", "area", "col"}
    BLOCK = {"h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "td", "th",
             "div", "blockquote", "figcaption", "dt", "dd"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []          # [(tag, is_slide, style)]
        self.slides = []         # 页信息列表
        self.imgs_no_alt = 0
        self.cur_slide = None
        self.buf = []
        self.buf_fs = 0.0
        self.slide_depth = 0
        self.css = []            # 内联 <style> 的内容，用于回读 .slide 的尺寸
        self.in_style = False

    @staticmethod
    def _px(style, prop):
        m = re.search(prop + r"\s*:\s*([\d.]+)px", style or "")
        return float(m.group(1)) if m else 0.0

    def _open_slide(self, attrs, cls=None):
        ad = dict(attrs)
        style = ad.get("style") or ""
        w = self._px(style, "width")
        h = self._px(style, "height")
        ds = (ad.get("data-size") or "").lower()
        if "x" in ds:
            try:
                w, h = [float(v) for v in ds.split("x", 1)]
            except ValueError:
                pass
        self.cur_slide = {
            "index": len(self.slides) + 1,
            "texts": [],
            "imgs": 0,
            "w": w or None,
            "h": h or None,
            "cls": cls or [],
        }
        self.slides.append(self.cur_slide)
        self.buf = []

    def _flush(self):
        txt = "".join(self.buf).strip()
        self.buf = []
        if txt and self.cur_slide is not None:
            self.cur_slide["texts"].append({"t": txt, "fs": self.buf_fs})

    def handle_starttag(self, tag, attrs):
        ad = dict(attrs)
        cls = (ad.get("class") or "").split()
        style = ad.get("style") or ""

        if tag == "style":
            self.in_style = True
            return

        if tag in self.VOID:
            if tag == "img":
                if self.cur_slide is not None:
                    self.cur_slide["imgs"] += 1
                if not ad.get("alt"):
                    self.imgs_no_alt += 1
            return

        is_slide = ("slide" in cls or "data-slide" in ad) and not self.slide_depth
        if is_slide:
            self._open_slide(attrs, cls)
            self.slide_depth = 1
        elif self.slide_depth:
            self.slide_depth += 1

        if tag in self.BLOCK:
            self._flush()
            self.buf_fs = self._px(style, "font-size") or self.buf_fs
        self.stack.append((tag, is_slide, style))

    def handle_endtag(self, tag):
        if tag == "style":
            self.in_style = False
            return
        if tag in self.VOID:
            return
        # 从栈顶往下找最近的同名开标签，匹配到就截断，容错比严格配对更好
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                _, is_slide, _ = self.stack[i]
                del self.stack[i:]          # 丢弃未闭合的中间节点，容错优先
                if tag in self.BLOCK:
                    self._flush()
                if is_slide:
                    self._flush()
                    self.slide_depth = 0
                    self.cur_slide = None
                break

    def handle_data(self, data):
        if self.in_style:
            self.css.append(data)
            return
        if self.cur_slide is not None and data.strip():
            self.buf.append(data)


def collect_css(html_text: str) -> str:
    """抓出文档里所有内联 <style> 的文本，供尺寸回读用。"""
    return "\n".join(re.findall(r"<style[^>]*>(.*?)</style>", html_text, re.S | re.I))


def css_decl(css: str, selector: str, prop: str):
    """在 CSS 文本里找 selector 那条规则，返回 prop 的像素值。只做朴素匹配。"""
    for m in re.finditer(r"([^{}]+)\{([^{}]*)\}", css):
        sels = m.group(1).strip().lower()
        if selector.lower() not in [x.strip() for x in sels.split(",")]:
            continue
        body = m.group(2)
        hit = re.search(r"(?:^|;)\s*" + prop + r"\s*:\s*([\d.]+)\s*(px)?", body)
        if hit:
            return float(hit.group(1))
    return None


def slide_size(rec, css):
    """优先行内尺寸 → data-size → 样式表里的 .slide 规则 → 默认值。"""
    if rec.get("w") and rec.get("h"):
        return rec["w"], rec["h"]
    for sel in (".slide", ".slide.slide", "section.slide", ".slide-page"):
        w = css_decl(css, sel, "width")
        h = css_decl(css, sel, "height")
        if w and h:
            return w, h
    return DEFAULT_SIZE


def lint(html_text: str):
    """返回 issue 列表。每条：{level, msg, where}"""
    issues = []
    sc = _Scanner()
    try:
        sc.feed(html_text)
    except Exception as e:  # 结构坏到解析器都炸
        return [{"level": "error", "msg": "HTML 解析失败：" + str(e), "where": ""}]

    if not sc.slides:
        issues.append({
            "level": "error",
            "msg": "没找到任何幻灯片。页面需要 <section class=\"slide\"> 作为一页的容器。",
            "where": "",
        })
        return issues

    tw, th = DEFAULT_SIZE
    css = collect_css(html_text)
    for s in sc.slides:
        tag = "第 %d 页" % s["index"]
        w, h = slide_size(s, css)
        if (int(w), int(h)) != (tw, th):
            issues.append({
                "level": "warn",
                "msg": "画布尺寸 %dx%d，与统一比例 %dx%d 不一致，导出或缩放会错位" % (w, h, tw, th),
                "where": tag,
            })
        total = sum(len(x["t"]) for x in s["texts"])
        if total == 0:
            issues.append({"level": "warn", "msg": "整页没有可读文字", "where": tag})
        elif total > 900:
            issues.append({
                "level": "warn",
                "msg": "文字总量 %d 字，超过单页建议上限 900 字，视觉上会挤" % total,
                "where": tag,
            })
        for t in s["texts"]:
            n = len(t["t"])
            fs = t["fs"]
            if fs and fs < 14 and n > 40:
                issues.append({
                    "level": "info",
                    "msg": "%d 字的内容用了 %gpx 字号，投影上基本看不清" % (n, fs),
                    "where": tag,
                })
            if fs and fs >= 24 and n > 90:
                issues.append({
                    "level": "warn",
                    "msg": "大字号（%gpx）承载了 %d 字，大概率溢出容器" % (fs, n),
                    "where": tag,
                })
            if re.search(r"(TODO|待补充|xxx|XXX|Lorem)", t["t"]):
                issues.append({"level": "warn", "msg": "存在占位文案：" + t["t"][:24], "where": tag})

    if sc.imgs_no_alt:
        issues.append({
            "level": "info",
            "msg": "%d 张图片缺 alt，读者用读屏软件时是空白" % sc.imgs_no_alt,
            "where": "全局",
        })

    return issues


# ---------------------------------------------------------------- 文件监听

class Watcher(threading.Thread):
    """轮询 mtime。比 watchdog 糙，但零依赖、跨平台稳。"""

    daemon = True

    def __init__(self, path: Path):
        super().__init__(name="deck-watcher")
        self.path = path
        self.mtime = 0.0
        self.stop_flag = False

    def run(self):
        LOGS_DIR.mkdir(exist_ok=True)
        while not self.stop_flag:
            try:
                m = self.path.stat().st_mtime
            except FileNotFoundError:
                time.sleep(1.0)
                continue
            if m != self.mtime:
                self.mtime = m
                self._check()
            time.sleep(1.0)

    def _check(self):
        try:
            text = self.path.read_text(encoding="utf-8")
        except Exception as e:
            print("[watch] 读取失败:", e)
            return
        issues = lint(text)
        rec = {
            "ts": datetime.now().isoformat(timespec="seconds"),
            "file": str(self.path),
            "bytes": len(text.encode("utf-8")),
            "count": len(issues),
            "issues": issues,
        }
        day = datetime.now().strftime("%Y%m%d")
        with open(LOGS_DIR / ("lint-%s.jsonl" % day), "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")

        if issues:
            print("[lint] %d 条问题" % len(issues))
            for it in issues[:8]:
                print("   [%s] %s%s" % (it["level"], it["msg"], (" @ " + it["where"]) if it["where"] else ""))
        else:
            print("[lint] 干净")


# ---------------------------------------------------------------- HTTP

class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT), **kw)

    def log_message(self, fmt, *args):
        # 静音静态资源噪音，只留 API
        if "/api/" in (self.path or ""):
            sys.stderr.write("  %s\n" % (fmt % args))

    # -- 小工具
    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    # -- 静态资源：只从 deck 所在目录取，防止越权读盘
    def _serve_asset(self, rel):
        import mimetypes
        from urllib.parse import unquote
        base = DECK.parent.resolve()
        # urlparse 不解码百分号，中文文件名必须先 unquote
        target = (base / unquote(rel).lstrip("/")).resolve()
        try:
            target.relative_to(base)          # 挡住 ../
        except ValueError:
            return self._plain(403, "forbidden")
        if not target.is_file():
            return self._plain(404, "not found")
        data = target.read_bytes()
        ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "image/svg+xml"):
            ctype += "; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def _plain(self, code, msg):
        body = msg.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # -- GET
    def do_GET(self):
        path = urlparse(self.path).path
        if path.startswith(ASSET_PREFIX):
            return self._serve_asset(path[len(ASSET_PREFIX):])
        if path == "/api/health":
            return self._json({"ok": True, "deck": str(DECK), "exists": DECK.exists()})
        if path == "/api/doc":
            if not DECK.exists():
                return self._json({"ok": False, "error": "deck 不存在"}, 404)
            return self._json({
                "ok": True,
                "html": DECK.read_text(encoding="utf-8"),
                "name": DECK.name,
                # 统一走 /__deck/，文件在项目内外都一样
                "base": ASSET_PREFIX,
                "dir": str(DECK.parent),
            })
        if path == "/api/lint":
            if not DECK.exists():
                return self._json({"ok": False, "issues": []}, 404)
            text = DECK.read_text(encoding="utf-8")
            return self._json({"ok": True, "issues": lint(text)})
        if path == "/api/tasks":
            TASKS_DIR.mkdir(exist_ok=True)
            items = sorted([p.name for p in TASKS_DIR.glob("task-*")], reverse=True)[:50]
            return self._json({"ok": True, "items": items})
        if path in ("/", ""):
            self.path = "/index.html"
        return super().do_GET()

    # -- POST
    def do_POST(self):
        path = urlparse(self.path).path

        if path == "/api/save":
            raw = self._body()
            try:
                text = raw.decode("utf-8")
            except UnicodeDecodeError:
                return self._json({"ok": False, "error": "非 UTF-8 内容"}, 400)
            DECK.parent.mkdir(parents=True, exist_ok=True)
            tmp = DECK.with_suffix(".tmp")
            tmp.write_text(text, encoding="utf-8")
            os.replace(tmp, DECK)
            return self._json({"ok": True, "path": str(DECK), "bytes": len(raw)})

        if path == "/api/upload":
            # 图片落到 deck 同级的 img/，HTML 里写相对路径；/__deck/ 映射会提供它
            import base64
            import uuid
            try:
                payload = json.loads(self._body().decode("utf-8"))
                name = Path(payload.get("name") or "").name
                ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
                if ext not in ("png", "jpg", "jpeg", "gif", "webp", "svg"):
                    return self._json({"ok": False, "error": "只支持 png/jpg/gif/webp/svg"}, 400)
                data_url = payload.get("data") or ""
                if "," not in data_url:
                    return self._json({"ok": False, "error": "图片数据格式不对"}, 400)
                raw = base64.b64decode(data_url.split(",", 1)[1])
                if len(raw) > 10 * 1024 * 1024:
                    return self._json({"ok": False, "error": "图片超过 10MB"}, 400)
                img_dir = DECK.parent / "img"
                img_dir.mkdir(parents=True, exist_ok=True)
                fname = "ppt-%s-%s.%s" % (
                    datetime.now().strftime("%Y%m%d-%H%M%S"), uuid.uuid4().hex[:6], ext)
                (img_dir / fname).write_bytes(raw)
                return self._json({"ok": True, "url": "img/" + fname,
                                   "path": str(img_dir / fname)})
            except Exception as exc:
                return self._json({"ok": False, "error": str(exc)}, 400)

        if path == "/api/task":
            try:
                task = json.loads(self._body().decode("utf-8"))
            except Exception:
                return self._json({"ok": False, "error": "任务不是合法 JSON"}, 400)
            TASKS_DIR.mkdir(exist_ok=True)
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            base = TASKS_DIR / ("task-" + stamp)
            (base.with_suffix(".json")).write_text(
                json.dumps(task, ensure_ascii=False, indent=2), encoding="utf-8")
            (base.with_suffix(".md")).write_text(task.get("prompt", ""), encoding="utf-8")
            rel = base.with_suffix(".md").relative_to(ROOT).as_posix()
            print("[task] 已生成", rel)
            return self._json({"ok": True, "path": rel})

        return self._json({"ok": False, "error": "unknown endpoint"}, 404)


# ---------------------------------------------------------------- 入口

def main():
    global DECK
    if len(sys.argv) > 1:
        DECK = Path(sys.argv[1]).resolve()
    if not DECK.exists():
        print("[!] 找不到文件:", DECK)
        sys.exit(1)

    watcher = Watcher(DECK)
    watcher.start()

    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    url = "http://%s:%d/" % (HOST, PORT)
    print("")
    print("  HTML PPT 编辑器")
    print("  ────────────────────────────────────────")
    print("  服务地址  %s" % url)
    print("  编辑文件  %s" % DECK)
    print("  任务目录  %s" % TASKS_DIR)
    print("  检查日志  %s" % LOGS_DIR)
    print("  Ctrl+C 退出")
    print("")
    try:
        webbrowser.open(url)
    except Exception:
        pass
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n  已退出")
    finally:
        watcher.stop_flag = True
        srv.server_close()


if __name__ == "__main__":
    main()
