import type { JsonValue } from '@eden/api'
export const ATTACHMENT_INPUT_CONTEXT_PREFIX = '本轮用户提供的附件引用：\n'
export const ATTACHMENT_HISTORY_RULES = '图片和文件作为持久附件独立保存，附件引用不是文件正文。attachmentHistory 提供当前会话可复用的近期附件；更早附件用 read_attachment(action=list,scope=history) 分页查询。需要重新看图时用 read_attachment(action=read,blobId=附件标识,encoding=image)，取得真实图像后再判断，不要用 base64 文本代替看图。上下文压缩不代表原图被删除。收藏和发送使用原始附件引用；模型图片是可能缩小的静态预览，GIF 预览只有首帧，不据此声称看过完整动画。无法辨认时明确说明；多个候选无法判断时询问用户，不猜选。'

/** Attachment references belong to the initiating input, never the system prefix. */
export function attachmentInputContext(attachments: readonly JsonValue[]): string {
  return attachments.length ? ATTACHMENT_INPUT_CONTEXT_PREFIX + JSON.stringify(attachments)
    + '\n引用用于读取对应附件；未读取的文件正文不能据此推断。' : ''
}
