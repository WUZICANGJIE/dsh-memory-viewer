# Memory Viewer

**简体中文** · [English](https://github.com/WUZICANGJIE/dsh-memory-viewer/blob/main/docs/README.en.md)

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 侧栏查看 Hindsight 记住了什么，找到对应的来源文档，或翻阅记忆库里的页面。查看器不会修改已存的记忆。

![记忆查看器中的记忆列表和详情（示例数据）](https://raw.githubusercontent.com/WUZICANGJIE/dsh-memory-viewer/main/docs/images/overview.png)

## 安装

查看内容需要 DSH 所有者权限，即使在本机访问也一样。

```sh
dsh plugin --profile web add dsh-memory-viewer
```

重启 DSH，刷新网页。

## 开始使用

1. 打开 **插件 → 记忆查看器 → 设置**，或点「记忆」面板右上角的齿轮。旧版 DSH 直接在插件详情页显示表单。按需填写 Hindsight 服务器地址、API 令牌和默认记忆库，点「保存并测试」。
2. 在侧栏打开「记忆」，选一条记录查看详情。即使没连接 Hindsight，也可以在「指令」里读工作区的 `AGENTS.md`。

## 开关和图标有什么区别？

安装 [Hindsight 集成](https://www.npmjs.com/package/@vectorize-io/hindsight-coding-agents) 后，打开「记忆」，右上方标签栏末尾的 **Hindsight** 开关控制当前 Web 配置下所有会话的记忆集成。关闭后仍可使用查看器。新会话中，工作区名称旁的图标只显示当前工作区的记忆策略，不代表服务器是否在线。两者都不会改写工作区规则。

**重新开启后继续旧对话，Hindsight 可能补传之前的消息，包括关闭期间的内容。** 默认记忆库只决定先打开哪个库，请用令牌限制可访问的范围。

---

[npm](https://www.npmjs.com/package/dsh-memory-viewer) · [MITNC-1.0 (MIT + NO CLAUDE)](https://github.com/WUZICANGJIE/dsh-memory-viewer/blob/main/LICENSE)

代码由 AI 编写，未经完整安全审计。
