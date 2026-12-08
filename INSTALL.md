# 安装 Request Metrics 1.5.1

本包适配 **OpenCode Desktop 2.4.2**，包含源码、测试和已构建的服务端／GUI 文件。普通安装不需要重新构建。安装需要 Node.js、npm 和可访问 npm 依赖源的网络；ZIP 不包含 `node_modules`。

## Windows 安装

1. 将 ZIP 中的全部文件解压到一个固定目录。推荐：

   ```text
   C:\Users\你的用户名\.config\opencode\extensions\request-metrics
   ```

   解压后，该目录应直接包含 `package.json`、`package-lock.json`、`runtime` 和 `src`，不要多套一层同名目录。

2. 在解压目录打开 PowerShell，安装运行依赖：

   ```powershell
   npm ci --omit=dev --ignore-scripts
   ```

   不要在 `runtime` 子目录执行此命令。运行文件通过上一级目录的 `node_modules` 查找依赖。

3. 备份 OpenCode 全局配置，合并插件项。默认配置是 `~/.config/opencode/opencode.json` 或 `opencode.jsonc`；设置了 `XDG_CONFIG_HOME` 时使用其下的 `opencode` 目录。保留现有配置和其他插件，只向 `plugins` 数组加入：

   ```json
   "./extensions/request-metrics/runtime"
   ```

   例如，原来没有插件时可写成：

   ```json
   {
     "plugins": ["./extensions/request-metrics/runtime"]
   }
   ```

   该相对路径适用于上面的推荐安装位置。如果解压在其他位置，请使用 `runtime` 目录的绝对路径，JSON 中优先使用正斜杠，例如 `"D:/OpenCodePlugins/request-metrics/runtime"`。已有此插件项时更新它，不要重复添加根目录和 `runtime` 两份入口。

4. 保存配置后 OpenCode 自动加载，不需要重启应用或服务。进入会话，点击“请求统计”或输入 `/metrics` 验证；需要时使用 `/reload` 重新加载配置。

## 验收

- `/metrics` 可打开，包含倍率、刷新、低缓存延迟、高延迟步长和线程免限制设置。
- 历史记录首次加载 30 条，可继续加载；右侧颜色条跨会话汇总当前提供商和模型，上旧下新，悬停展示对应请求详情。
- 仅颜色条使用 **85% 黄、60% 红**的渐变；低于 60% 时按 1 秒周期从不透明渐隐到透明，然后瞬间恢复。详情中的缓存率仍使用原有 90% 黄／80% 红。
- 新安装默认倍率 0.10，低缓存延迟默认关闭。已有会话倍率和模型设置继续保留，不要为了验收重置设置。
- 熔断异常要求同时满足 **缓存率 <60% 且按所属会话倍率计算的费用 >$0.01**。首请求、subagent 执行首请求、父会话发起 subagent 的调用、熔断后预热等按既定规则豁免。颜色条闪烁不代表该请求一定计入熔断异常。
- 渠道未知显示 `—`，不影响其他统计；TokenBits 渠道匹配使用 OpenCode 已配置的提供商凭据，无需在本包或提示词中填写 Key。

## 更新、卸载与兼容性

更新时先备份原插件目录和全局配置，再覆盖文件并执行依赖安装命令。保留原有提供商、会话数据和插件存储。不要复制另一台机器的 OpenCode 配置或数据库来安装此包。

卸载时从全局配置移除对应插件项；仅隐藏界面可在 Settings > Extensions > Plugins 关闭 GUI，但服务端行为以插件配置项为准。

本包使用 experimental GUI 接口，并适配 2.4.2 的聊天 DOM。其他版本是否兼容需要实际验证，不能仅靠修改版本号保证兼容。更完整的功能和限制见 `README.md`。

## 需要重新构建时

在插件根目录运行：

```powershell
npm ci --ignore-scripts
npm run check
npm test
npm run build
```

构建会同时更新根目录和 `runtime` 中的运行文件。给 AI 的安装摘要提示词见 `INSTALL-PROMPT.md`。
