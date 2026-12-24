/** Company fork: the relay's entries in upstream's menus and sidebar. */
export const RELAY_SEND_LABEL = "发送接力…";
export const relaySendManyLabel = (count: number) => `${RELAY_SEND_LABEL}（${count}）`;
export const relayInboxLabel = (waiting: number) =>
  waiting > 0 ? `对话接力（${waiting} 个等着恢复）` : "对话接力";
/** Null while it is still packing, which has no measure. */
export const relaySendingLabel = (progress: number | null) =>
  progress === null ? "正在准备接力…" : `正在发送接力 ${Math.floor(progress * 100)}%`;
