# 给模型的说明

这份文件是给 agent 读的。人改的路径在 README.md。

## 你面对的东西

`demo/deck.html`（或用户指定的文件）是一份 **1280×720 的 HTML 幻灯片**，每一页是一个 `<section class="slide">`。没有 JSON 中间层，你改 HTML，用户那边刷新就能看到。

## 定位规则

要改某个元素，先拿选择器。编辑器里选中元素时，底部状态栏和属性面板顶部会显示完整路径，形如：

```
body > section.slide.cover:nth-of-type(1) > h1
```

这个路径可以直接用 `querySelector` 验证。别用「第几个 div」这种脆弱定位。

## 任务文件

用户点「生成任务」后，`tasks/task-<时间戳>.md` 里会有：

```markdown
# HTML PPT 修改任务

文件：`deck.html`　第 3 页
定位：`body > section.slide:nth-of-type(3) > h2`

## 要改什么
把标题压到一行

## 当前代码
```html
<h2 class="...">把 DevTools 那套检查器搬进编辑器</h2>
```

## 约束
1. 直接修改 HTML 文件里该选择器对应的节点，不要重排整页结构。
2. 保持 1280×720 画布比例、不溢出。
3. 保留原有的 class 命名与样式体系。
4. 改完只输出 diff 或替换后的片段。
```

同名的 `.json` 是结构化版本，字段有 `file` / `slide` / `selector` / `rect` / `instruction` / `html` / `prompt`。

## 改的时候守这些

1. **最小改动**。只动目标节点。整页重排会让用户丢失手改的部分。
2. **别碰样式体系**。样式集中在 `<style>` 里，能改 class 规则就别堆行内样式；只有一次性覆盖才用 `style`。
3. **别加框架**。不引入新依赖、不写构建步骤，这份文件要能用浏览器直接打开。
4. **别超框**。1280×720 是硬约束，`.slide` 有 `overflow:hidden`，超出会被裁掉且不报错。
5. **保留语义**。`h1`/`h2`/`p`/`li` 的层级关系是静态检查的依据，别为了调样式换成 `div`。

## 检查反馈

服务监听文件变化，跑完检查会写 `logs/lint-YYYYMMDD.jsonl`：

```json
{"ts":"2026-12-03T20:31:18","file":"...deck.html","bytes":7783,"count":1,
 "issues":[{"level":"warn","msg":"存在占位文案：TODO 待补充...","where":"第 5 页"}]}
```

改完一轮读这个文件确认收敛，比让人肉眼检查快。

## 常见改法

| 需求 | 做法 |
|---|---|
| 标题太长溢出 | 改字号或 `letter-spacing`，不要加 `overflow:hidden` 掩盖 |
| 配色不统一 | 改 `:root` 里的 CSS 变量，别逐个元素改 |
| 卡片留白不均 | 改 grid 的 `gap` 和 padding，别用 `transform` 硬挪 |
| 增一页 | 复制现有 `<section class="slide">`，改内容；别忘同步 `.footer` 里的页码 |
| 去掉某块 | 删整个块，别留空 `<div>`——静态检查会报「整页没有可读文字」 |
