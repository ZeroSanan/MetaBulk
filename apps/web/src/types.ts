export type Role = 'ADMIN' | 'AGENT';
export interface User { id: string; email: string; name: string; role: Role }
export interface PhoneNumber {
  id: string; phoneNumberId: string; displayNumber: string; verifiedName: string | null; label: string | null;
  qualityRating: string | null; messagingTier: string | null; sendRatePerSec: number; active: boolean; unread: number;
}
export interface Tag { id: string; name: string; color: string | null }
export interface ConversationSummary {
  id: string;
  contact: { id: string; name: string | null; profileName: string | null; phone: string; optInStatus: string; tags: Tag[] };
  phoneNumber: { id: string; displayNumber: string; label: string | null; verifiedName: string | null };
  assignedTo: { id: string; name: string } | null;
  unreadCount: number; lastMessageAt: string | null; lastMessagePreview: string | null; lastInboundAt: string | null;
  windowOpen: boolean; windowExpiresAt: string | null; archived: boolean;
}
export interface Message {
  id: string; conversationId: string; direction: 'INBOUND' | 'OUTBOUND'; wamid: string | null; type: string; body: string | null;
  payload: any; status: 'QUEUED' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED' | 'RECEIVED';
  errorCode: number | null; errorMessage: string | null; timestamp: string; replyToWamid: string | null; campaignId: string | null;
  sentBy: { id: string; name: string } | null;
  media: { id: string; mimeType: string; fileName: string | null; sizeBytes: number | null; ready: boolean; error: string | null } | null;
}
export interface TemplateVariables {
  headerFormat: string | null; header: string[]; body: string[]; buttons: { index: number; type: string; vars: string[] }[];
}
export interface Template {
  id: string; name: string; language: string; category: string; status: string; parameterFormat: string;
  components: any[]; variables: TemplateVariables; preview: string; syncedAt: string;
}
export interface TemplateValues {
  header?: Record<string, string>; body?: Record<string, string>; buttons?: Record<string, string>;
  headerMediaLink?: string; headerFileName?: string;
}
