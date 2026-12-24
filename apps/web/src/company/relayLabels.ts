/** Company fork: the relay's entries in upstream's menus and sidebar. */
export const RELAY_SEND_LABEL = "发送接力…";
export const relaySendManyLabel = (count: number) => `${RELAY_SEND_LABEL}（${count}）`;
export const relayInboxLabel = (waiting: number) =>
  waiting > 0 ? `对话接力（${waiting} 个等着恢复）` : "对话接力";
