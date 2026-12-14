# 提问引导 · dsh-ask-guide

在 DSH（DeepSeek Harness）里，用户发出消息之后、模型开始动手之前，注入一段很短的流程检查提示：
模型先判断目标、交付物、范围与验收方式是否足以直接执行；如果存在真正影响结果的关键缺口，
就先调用 DSH 自带的 `ask_user_question` 向你确认，而不是猜测后闷头开工。

- 使用 DSH 自带的提问卡片，不自建界面、不弹插件自己的窗口。
- 提示模型调用 `ask_user_question` 时带上 `timeout: 7200`（秒，两小时），避免等待被默认时限打断；
  当前工具定义没有 `timeout` 字段时，该条按提示词要求被忽略。
- 不额外调用模型，不读写会话存储；注入内容只存在于本轮请求里。

## 行为

- 每条用户消息触发一次检查（`triggerMode: always`）；`first` 只在会话第一轮注入。
- 纯寒暄、致谢、追问上一步结果时，提示词要求模型直接回答，不要为了提问而提问。
- 用户回答 `ask_user_question` 后模型继续执行；已问过的问题不重复问。
- 子智能体（subagent）不注入；同一轮（turn）只注入一次。
- 运行诊断写到 `$DSH_HOME/dsh-ask-guide.log`（默认 `~/.dsh/dsh-ask-guide.log`），记录
  `loaded` / `hook-attached` / `pre-step-first` / `inject` / `skip` 等事件。

## 安装

1. 把包装进 profile（任选其一）：

   - DSH 的 **Plugins** 面板 → **Add plugin**，填本仓库地址或选择本地目录；
   - 或命令行：`dsh plugin --profile <name> add github:Esdux/dsh-ask-guide`。

2. 确认 profile 的 `cordis.patch.yml` 里有本插件条目。插件管理器安装时会自动写入；手动安装时在末尾加：

   ```yaml
   - insert:
       - id: dsh-ask-guide
         name: dsh-ask-guide
         config:
           enabled: true
           triggerMode: always
           timeoutSeconds: 7200
           maxQuestions: 3
   ```

3. 重启 DSH，发一条消息，会话里应出现 `[提问引导 · 本轮开始前的检查]` 段落。

## 配置

改 profile `cordis.patch.yml` 里本插件行的 `config`：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉后不再注入 |
| `triggerMode` | `always` | `always` 每条消息；`first` 只在第一轮 |
| `timeoutSeconds` | `7200` | 提示模型传给 `ask_user_question` 的等待秒数（上限 2147483） |
| `maxQuestions` | `3` | 单次最多几个问题（上限 6） |

## 实现要点与已知限制

- 注入消息是 user 角色、`source.kind: 'ask-guide'`。**不能**标成 `runtime-context`：
  `dsh-agent-loop` 在 `src/agent.ts:469-480` 遇到该 kind 会丢弃原消息、改用宿主自己的
  `runtimeContext.project()` 结果，注入正文会消失（表现为日志有 `inject`、模型却看不到提示词）。
- 热重载只替换插件代码，不会给已存在的会话 agent 重新触发 `agent/created`。插件在 `apply` 时
  直接遍历 `ctx.get('agents').list()` 补挂 pre-step，并在 3 秒后再补一次（`late-agents`）；重启同样生效。
- `timeout` 只在 DSH 的 `tool-ask-user` 处于 `mode: timed` 时生效；默认阻塞模式会一直等待，该参数被忽略。
- 已在 DSH 0.2.2-rc.5 实测：注入段落出现在请求上下文里。

## 测试

```sh
npm install
npm test
```

`tests/mock.test.mjs` 用假 ctx/agent 覆盖：正常注入且保留原 decision 字段、非 step 1、disabled、
子代理不挂载、同 turn 去重、`triggerMode: first`、ask 迟到回答跳过、连续两轮注入。测试会把
`DSH_HOME` 指到临时目录，不写你的真实诊断日志。

## 许可

MIT
