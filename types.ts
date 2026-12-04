export enum PacketType {
  HANDSHAKE_INIT = 0x01,
  HANDSHAKE_RESP = 0x02,
  DATA_MSG = 0x03,
  DISCONNECT = 0x05,
  ACK = 0x06,
  VAULT_ENTRY = 0x10,
}

export type LinkState = 'offline' | 'waiting' | 'handshake' | 'connected';

export type Activity = 'idle' | 'lineBusy' | 'sending' | 'awaitingAck' | 'responding' | 'disconnecting';

export interface ProtocolSnapshot {
  link: LinkState;
  activity: Activity;
  /** True while a transmission from someone else is being received. */
  carrier: boolean;
  peerName: string;
  /** Short code both sides can compare to rule out a man-in-the-middle. */
  safetyCode: string;
  connectedAt: number | null;
}

export type NoticeCode = 'NO_RESPONSE' | 'PEER_DISCONNECTED' | 'LINK_ESTABLISHED';

export type MessageStatus = 'sending' | 'delivered' | 'received' | 'failed';

export interface Message {
  id: string;
  sender: 'self' | 'peer';
  text: string;
  senderName?: string;
  timestamp: number;
  status: MessageStatus;
}
