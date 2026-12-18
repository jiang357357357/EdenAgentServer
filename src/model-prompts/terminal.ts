import type { TerminalTarget } from '@eden/api'

export function terminalToolContext(terminal: TerminalTarget | null): string {
  const shell = terminal?.kind === 'wsl'
    ? `WSL ${terminal.distribution}，优先使用启用 pipefail 的 bash，无 bash 时使用 /bin/sh 并在支持时启用 pipefail`
    : process.platform === 'win32' ? '本机 PowerShell' : '本机 /bin/sh'
  const rules = [
    `当前终端：${shell}。`,
    '命令缺失、依赖安装失败、网络解析异常或反复超时时，若技能目录有 environment-doctor，使用 load_skill 读取相关排查步骤。不要对普通业务错误反复检查环境。',
    'command 和 checkEnvironment 二选一。开发环境不明时用 checkEnvironment="local" 检查解释器、Playwright、浏览器缓存及代理变量。需要排查 npm 联网时用 checkEnvironment="npm" 分别检查 DNS 和公共仓库连通性。缓存目录存在不能证明模块或浏览器可用。',
    '默认超时 30 秒。先限定搜索目录和深度，耗时任务可指定 timeoutSeconds。timedOut 表示只收到部分输出，执行结果未知，重试前先核实副作用。',
    '每次调用是独立 shell，环境变量、cd 和 shell 选项不跨调用保留；文件工具直接访问本机，相对路径以当前工作区为基准，不依赖 WSL。',
    'Node 脚本受最近上层 package.json 的 type 影响；临时 CommonJS 脚本用 .cjs，ES 模块用 .mjs。',
    '检查关键步骤的真实退出码；后续成功命令、未启用 pipefail 的管道或 || true 都可能掩盖失败。',
    'grep 的退出码 1 只表示没有匹配，2 才表示错误；需要允许无匹配时仅显式处理 1，保留其他错误。命令结果的 outcome 根据整个 shell 退出码判定，不能据此反推每个步骤。',
  ]
  if (terminal?.kind === 'wsl') rules.push(
    '默认非交互且不加载登录配置。需要用户的 Bash 登录环境时可为本次调用指定 wslLogin=true，会执行登录脚本，仍不提供交互终端。虚拟环境需在同一次命令中激活。',
    '宿主已用 wslpath 自动转换并进入当前工作目录，优先使用相对路径。另一个 Windows 绝对路径须先用 wslpath 转换，不能直接传给 Linux shell。',
    'localhost 代理未镜像警告表示 WSL 无法沿用该地址的 Windows 代理，不代表所有请求都失败；分别检查目标连接和代理可达性，不擅自关闭代理或重启发行版。',
    '跨调用临时文件优先放到 "$TMPDIR"，宿主为当前工作目录提供用户主目录下的持久临时目录；/tmp 可能是 tmpfs，发行版停止或重启后内容不保留。',
    'TMPDIR 是临时文件的推荐位置，虚拟环境也可放在其他有写权限的持久目录；只有具体命令证实权限或挂载限制时，才能报告某路径不可用。WSL 与本机运行时依赖独立，WSL 缺少 ffmpeg 不代表内置视频工具缺少 FFmpeg。',
    'WSL 的后台进程、nohup 和 systemd 服务不保证 Windows 开机自启或发行版持续运行；不能仅凭一次 HTTP 成功承诺重启后可用。超时或取消后执行结果可能未知，先核实再决定是否重试。',
  )
  return rules.join('\n')
}
