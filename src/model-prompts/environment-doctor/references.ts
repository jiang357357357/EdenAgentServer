const shell = `# 找不到命令、权限或超时

先读 exec_command 的当前终端说明。一次调用只检查一件关键的事，单独记录退出码、输出和预期证据。

## Windows
在 PowerShell 读取 scripts/inspect-windows.ps1，将核对后的脚本正文作为 command。nativeExitProbe=37 表示探针成功取得子进程刻意返回的 37，脚本自身应退出 0。not-on-path 只说明当前搜索路径没找到。WindowsApps 中的 Python 可能是应用执行别名，用 py -0p 核对已安装解释器，避免直接触发商店。
若 .EXE 或 .CMD 缺失，先检查 PATHEXT 和 ComSpec。可在同一次 PowerShell 调用内给 PATHEXT 补缺失扩展名并复测，保留其他项。命令路径有空格时用调用运算符 & 和带引号的绝对路径。执行 npm.cmd 可排除 npm.ps1 脚本策略问题。原生命令后立刻读取 $LASTEXITCODE，变量为空或预期标记缺失都需继续核对。

例如，确认当前进程缺少执行扩展名且项目需要 Node 时，在同一调用内执行以下命令，退出终端后改动自动失效。

~~~powershell
foreach ($ext in '.EXE','.CMD') { if ($ext -notin ($env:PATHEXT -split ';')) { $env:PATHEXT += ';' + $ext } }
$LASTEXITCODE = $null
node.exe --version
if ($null -eq $LASTEXITCODE) { exit 1 } else { exit $LASTEXITCODE }
~~~

## Linux 与 WSL
读取 scripts/inspect-linux.sh 检查 PATH 命中、工作目录和临时目录权限。对单个缺失命令先用 command -v，再核对项目的 .venv/bin、node_modules/.bin 或已知安装位置。优先用已确认的绝对路径。遇到 EACCES 先确认目标是文件还是目录、属主、执行位和挂载方式，选择任务允许的可写目录，避免扩大整个目录的权限。

## 超时
默认 30 秒，timeoutSeconds 可设 1 到 600。timedOut=true 或 outcome=unknown 时先查目标文件、任务记录或进程状态。首次搜索限定项目和已知缓存，例如 find . -maxdepth 3 -name package.json。只在确实需要且重试安全时增加时限。输出超过 1 MiB 可能截断，缩小范围或分页。不要从截断结果推断文件不存在。`

const wsl = `# WSL 环境与解析配置

在出错的发行版、同一工作区运行 scripts/inspect-wsl.sh。退出 2 表示尚未确认 WSL，退出 1 表示解析配置值得复查。声明了 nameserver 仍需要实际解析验证。若 wsl.exe 本身启动失败，在 Windows 端单独核对 wsl.exe --list --verbose，不要把枚举超时解释成未安装。

- 命令缺失时对比默认和 wslLogin=true 的 local 自检。登录脚本可以修改 PATH，也可能只在交互会话加载开发工具。确认实际解释器后优先直接使用。Windows 的模块与 Linux 模块分开。工作区已自动转换，其他路径用 wslpath 转换。
- DNS 异常时，先确认原目标。在 WSL 用 getent hosts registry.npmjs.org >/dev/null 检查公共 npm 域名，按需要在 Windows 端用 Resolve-DnsName registry.npmjs.org -ErrorAction Stop | Out-Null 对照。其他目标换成对应主机名。两端都失败时先查上游，只有 WSL 失败时再看发行版配置。
- broken-or-inaccessible-link 时用 readlink /etc/resolv.conf 和文件访问权限区分目标丢失与权限不足。核对 /etc/wsl.conf 中 generateResolvConf、宿主 .wslconfig 中 DNS 隧道配置及当前解析服务。尊重企业 DNS、VPN 和用户自管配置。
- 确认 WSL 管理的目标缺失时，优先恢复自动生成。仅在已获授权且相关工作已保存时才重启相应环境。若无法中断会话，且已核实本机 DNS 隧道地址能正确回答原域名，可在授权后排他创建缺失的目标文件，保持原链接，遇已有文件或路径变化即停。记录临时修复范围，重启后复查。不要照搬另一台机器的 DNS 地址。
- NAT 下的 localhost 代理提示只证明镜像受限。先验证直连和代理需求。确需 Windows 回环代理时，核实系统支持后可建议镜像网络和自动代理。这是全局 WSL 设置，改动前保留原值，明确影响所有发行版。不要开放局域网监听或为了消除提示关闭代理。

修复后复测原命令，区分当前有效、待重启和重启后已验证。`

const network = `# DNS、代理与包仓库

先看原命令实际访问的主机。仅对需要公共 npm 的任务运行 checkEnvironment="npm"。私有源只在本机比较主机名，别打印带令牌的 URL 或整份 npm 配置。
- dnsExit=0 且 npmExit=0 表示本次公共仓库探测通过。再复测原包的只读元数据查询，仍可能有包名、版本、权限或镜像差异。
- EAI_AGAIN 表示当次解析暂时失败，ENOTFOUND 还要检查拼写。DNS 失败而 npm ping 成功可能由代理代为解析，也可能是间歇性故障。缺失 node 或 npm、退出 127 时先检查运行环境，不能直接判定断网。
- DNS 成功但请求超时或被拒绝时，检查目标端口、代理可达性与绕过规则。证书错误要核对时钟、证书链和受信任的企业 CA。401、403、407 分别结合仓库与代理身份检查。不要关闭 TLS 校验、泄露凭据或擅自换源。
- 没有 npm 时，可在 Python 3 中运行 scripts/check-network.py，分别检查公共 npm 域名和 HTTPS。仅在允许访问该站点时执行。Python 的代理和证书环境可能与 npm 不同。没有 Python 时，Windows 用 Resolve-DnsName，Linux 用 getent hosts，再用系统 HTTPS 客户端限时检查实际目标。
- WSL 与 Windows 结果不同，读取 references/wsl.md。网络失败不妨碍能离线完成的工作。

修复优先限制在单次命令中。只在目标代理可信且可达、用户同意时调整代理。对照原环境和原请求验证，不提交任何代理凭据。`

const dependencies = `# Python 与 Node 依赖

确认实际工作目录、项目清单、锁文件和运行命令。不要仅凭一条导入错误全局安装软件。

## Python
使用失败时同一解释器。可把 scripts/check-dependencies.py 正文通过 Bash 单引号 heredoc 或 PowerShell 单引号 here-string 传给该解释器的 -B -。脚本仅检查模块能否发现。再用该解释器的 -m pip --version 核对 pip 归属。若模块已发现但导入失败，查看最早异常、同名文件遮蔽、动态库和版本匹配。
优先直接使用项目 .venv/bin/python 或 .venv\\Scripts\\python.exe。激活只在当前命令有效。需要安装时先确认项目约束和授权，优先复用项目管理器及锁定版本，避免污染系统 Python。修复后用同一解释器复测原导入。
例如，项目已声明 Playwright 且当前 Linux 环境选错时，先运行 .venv/bin/python -B -c "import playwright"。若成功，用同一路径运行原脚本。若失败，按项目已批准的依赖同步流程补齐，再复测。导入成功后仍要单独验证浏览器启动。

## Node
用 node --version 和项目声明核对版本，在失败入口相同的包目录执行 node -p "require.resolve('playwright')"。ESM、工作区子包和包导出限制也会影响解析。核对依赖在该包的声明、锁文件、安装目录和生产安装是否排除了开发依赖。
按项目现有工具选择 npm、pnpm 或其他管理器。优先复用已安装的项目命令。需要补包时确认作用范围、版本、锁文件变化及安装脚本影响。避免无授权的自动下载、清缓存、删除 node_modules 或重写锁文件。复测原入口，再执行目标任务。`

const browser = `# 浏览器与自动化

将 Python 包 playwright、Node 包 playwright 或 playwright-core、浏览器可执行文件视为三项独立证据。EDEN 内置浏览器与当前终端的依赖也可能分开。

1. 只需检查网页时，先找可用的 browser_inspect，用可访问的 HTTP(S) 页面核对 DOM、控制台、错误和截图。需要真实交互或登录状态时按工具目录选择已授权的浏览器能力。
2. 需要本地浏览器时，先核对 local 自检列出的缓存与系统安装目录。确认可执行文件及版本，必要时在临时配置目录做最小启动检查。缓存目录存在不保证可运行，Linux 还可能缺动态库。不要为启动浏览器关闭安全沙箱。
3. 任务明确依赖 Playwright 时，按 references/dependencies.md 选择实际使用的一种语言。对照工具所需的浏览器版本与缓存位置，授权后只补缺失项。通过创建页面、读取预期内容、正常关闭验证。
4. 命令成功、DOM 导出或截图不能替代测试断言。检查失败标记、页面异常和实际交互。音频需要真实用户手势和可观察的播放证据。脚本直接修改游戏状态只能证明局部逻辑，不等同完整通关。`

export const repairNotes = {
  'references/shell.md': shell,
  'references/wsl.md': wsl,
  'references/network.md': network,
  'references/dependencies.md': dependencies,
  'references/browser.md': browser,
} as const
