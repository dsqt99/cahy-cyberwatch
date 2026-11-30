import { pgRequest } from './client'

export type NotificationLevel = 'info' | 'warning' | 'error' | 'success'

export interface NotificationItem {
  id: string
  title: string
  message: string
  level: NotificationLevel
  source?: string | null
  link?: string | null
  is_read: boolean
  created_at: string
}

export interface NotificationEventsConfig {
  fb_checkpoint: boolean
  hot_negative: boolean
  warmup_status: boolean
  system_error: boolean
}

export interface NotificationSettingsData {
  telegram: {
    enabled: boolean
    chat_id: string
    has_bot_token: boolean
    bot_token_masked: string
  }
  email: {
    enabled: boolean
    status: 'in_development' | string
  }
  events: NotificationEventsConfig
}

export async function fetchNotifications(limit = 30): Promise<{ data: NotificationItem[]; unreadCount: number }> {
  return pgRequest<{ data: NotificationItem[]; unreadCount: number }>(`/api/notifications?limit=${limit}`)
}

export async function markNotificationRead(id: string): Promise<{ ok: boolean }> {
  return pgRequest<{ ok: boolean }>(`/api/notifications/${encodeURIComponent(id)}/read`, {
    method: 'PATCH',
  })
}

export async function markAllNotificationsRead(): Promise<{ ok: boolean }> {
  return pgRequest<{ ok: boolean }>('/api/notifications/read-all', {
    method: 'POST',
  })
}

export async function fetchNotificationSettings(): Promise<NotificationSettingsData> {
  const res = await pgRequest<{ data: NotificationSettingsData }>('/api/notifications/settings')
  return res.data
}

export async function saveNotificationSettings(payload: {
  telegram: { enabled: boolean; chat_id: string; bot_token?: string }
  events: NotificationEventsConfig
}): Promise<NotificationSettingsData> {
  const res = await pgRequest<{ ok: boolean; data: NotificationSettingsData }>('/api/notifications/settings', {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
  return res.data
}

export async function testTelegramNotification(payload: {
  bot_token?: string
  chat_id?: string
}): Promise<{ ok: boolean; message?: string; message_id?: number | null }> {
  return pgRequest<{ ok: boolean; message?: string; message_id?: number | null }>(
    '/api/notifications/test-telegram',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  )
}
