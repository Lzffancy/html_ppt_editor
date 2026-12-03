#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""后端回归：lint 规则 + 结构扫描 + HTTP 接口。

    python tests/test_server.py

不需要浏览器，不启动端口（HTTP 部分用 werkzeug 风格的手工 socket 太重，
这里直接调 Handler 背后的纯函数，接口连通性由 tests/e2e.mjs 覆盖）。
"""

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import server  # noqa: E402


GOOD = """<!DOCTYPE html><html><head><style>
.slide{width:1280px;height:720px;position:relative;overflow:hidden}
</style></head><body>
<section class="slide"><h1>标题</h1><p>一句话说明。</p></section>
<section class="slide"><h2>第二页</h2><ul><li>要点</li></ul></section>
</body></html>"""


class TestSlideDetection(unittest.TestCase):

    def test_finds_sections(self):
        sc = server._Scanner()
        sc.feed(GOOD)
        self.assertEqual(len(sc.slides), 2)
        self.assertEqual(sc.slides[0]["texts"][0]["t"], "标题")

    def test_nested_slide_not_double_counted(self):
        html = ('<section class="slide"><div class="slide">'
                '<h1>内层</h1></div></section>')
        sc = server._Scanner()
        sc.feed(html)
        self.assertEqual(len(sc.slides), 1)

    def test_malformed_html_does_not_raise(self):
        sc = server._Scanner()
        sc.feed('<section class="slide"><h1>未闭合<section class="slide"><p>嵌套')
        # 不崩就是通过；数量不做强约束
        self.assertGreaterEqual(len(sc.slides), 1)

    def test_data_attribute_counts_as_slide(self):
        sc = server._Scanner()
        sc.feed('<div data-slide="1"><p>页一</p></div>')
        self.assertEqual(len(sc.slides), 1)


class TestCssSize(unittest.TestCase):

    def test_reads_width_from_stylesheet(self):
        css = server.collect_css(GOOD)
        self.assertEqual(server.css_decl(css, ".slide", "width"), 1280.0)
        self.assertEqual(server.css_decl(css, ".slide", "height"), 720.0)

    def test_inline_style_wins(self):
        rec = {"w": 1000, "h": 600, "cls": ["slide"]}
        self.assertEqual(server.slide_size(rec, ""), (1000, 600))

    def test_data_size_attribute(self):
        sc = server._Scanner()
        sc.feed('<section class="slide" data-size="1600x900"><p>x</p></section>')
        self.assertEqual((sc.slides[0]["w"], sc.slides[0]["h"]), (1600, 900))

    def test_fallback_to_default(self):
        rec = {"w": None, "h": None, "cls": ["slide"]}
        self.assertEqual(server.slide_size(rec, ""), (1280, 720))


class TestLintRules(unittest.TestCase):

    def names(self, issues):
        return [i["level"] for i in issues]

    def test_clean_deck_has_no_issues(self):
        self.assertEqual(server.lint(GOOD), [])

    def test_no_slide_container(self):
        issues = server.lint("<html><body><p>纯文本</p></body></html>")
        self.assertEqual(len(issues), 1)
        self.assertEqual(issues[0]["level"], "error")
        self.assertIn("没找到任何幻灯片", issues[0]["msg"])

    def test_wrong_canvas_size(self):
        html = ('<html><head><style>.slide{width:1600px;height:900px}</style></head>'
                '<body><section class="slide"><p>内容</p></section></body></html>')
        issues = server.lint(html)
        self.assertTrue(any("尺寸" in i["msg"] for i in issues))

    def test_empty_slide(self):
        html = ('<html><head><style>.slide{width:1280px;height:720px}</style></head>'
                '<body><section class="slide"></section></body></html>')
        self.assertTrue(any("没有可读文字" in i["msg"] for i in server.lint(html)))

    def test_text_overflow(self):
        body = "长" * 950
        html = ('<html><head><style>.slide{width:1280px;height:720px}</style></head>'
                '<body><section class="slide"><p style="font-size:18px">%s</p>'
                '</section></body></html>' % body)
        self.assertTrue(any("超过单页建议上限" in i["msg"] for i in server.lint(html)))

    def test_big_font_with_long_text(self):
        body = "字" * 120
        html = ('<html><head><style>.slide{width:1280px;height:720px}</style></head>'
                '<body><section class="slide"><h1 style="font-size:40px">%s</h1>'
                '</section></body></html>' % body)
        self.assertTrue(any("大概率溢出" in i["msg"] for i in server.lint(html)))

    def test_placeholder_copy(self):
        html = ('<html><head><style>.slide{width:1280px;height:720px}</style></head>'
                '<body><section class="slide"><p>TODO 待补充</p></section></body></html>')
        self.assertTrue(any("占位文案" in i["msg"] for i in server.lint(html)))

    def test_image_missing_alt(self):
        html = ('<html><head><style>.slide{width:1280px;height:720px}</style></head>'
                '<body><section class="slide"><p>图注</p><img src="a.png"></section></body></html>')
        issues = server.lint(html)
        self.assertTrue(any("缺 alt" in i["msg"] for i in issues))

    def test_issue_shape(self):
        for i in server.lint("<p>x</p>"):
            self.assertEqual(set(i.keys()), {"level", "msg", "where"})


class TestDemoDeck(unittest.TestCase):
    """demo 自己必须大体干净，只允许留一个刻意的占位文案。"""

    def test_demo_only_has_placeholder(self):
        text = (ROOT / "demo" / "deck.html").read_text(encoding="utf-8")
        issues = server.lint(text)
        self.assertEqual(len(issues), 1, json.dumps(issues, ensure_ascii=False))
        self.assertIn("占位文案", issues[0]["msg"])

    def test_demo_is_five_slides(self):
        text = (ROOT / "demo" / "deck.html").read_text(encoding="utf-8")
        sc = server._Scanner()
        sc.feed(text)
        self.assertEqual(len(sc.slides), 5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
