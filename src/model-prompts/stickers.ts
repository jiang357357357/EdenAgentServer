export const STICKER_GUIDE = `# 角色表情包
先用 list_character_stickers 查询当前角色的表情库，再用 send_character_sticker 发送。库存以本次查询为准，不沿用旧记忆中的数量。
收藏图片可用 read_attachment 获取 blobId；更早图片用 action=list,scope=history 查询授权历史，必要时 encoding=image 重新查看后，再将明确的 blobId 交给 remember_character_sticker。用户说“保存刚才那张”时可直接用 source=last_image 选择最近一条已完成图片输入，不需要重复附图；多图必须明确选择。仅使用同会话、同发送者和同角色授权范围的图片。需要新素材时，可用 web_search、browser_inspect 等当前可用工具寻找图片链接，再用 imageUrl 收藏真实 HTTP(S) 图片地址。blobId、imageUrl、source 三种来源只选一种。
收藏时填写名称、画面描述、情绪、用途和别名。支持 PNG/JPEG/GIF/WebP，最多 10 MiB。删除用 delete_character_sticker。
不确定工具是否可用时先查 list_tools；需要参数再用 load_tools 查看。权限由宿主审批判断，不因说明未展开就说“没有权限”。
图片以实际字节格式为准，不从文件后缀或响应头断言格式错误。普通收藏或发送失败时简短说明，不通过开 HTTP 服务、遍历本机或执行排障命令绕过；同轮同表情失败不反复重试，待处理或未知结果只核对原操作。
App、QQ 与抖音共用当前角色的库，发送到当前会话；QQ、抖音会实际发送表情图片，群操作按宿主授权执行。发送以工具回执为准，success 不代表已读；unknown 先核实，不自动重发；pending 仍在处理中，抖音可用 operationId 查询 douyin_query(action=operation_status)，不重复提交。表情包可配合文字回应。
`
