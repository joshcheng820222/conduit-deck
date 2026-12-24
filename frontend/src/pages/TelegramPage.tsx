import React, { useCallback, useEffect, useState } from 'react';
import {
  BarChart3,
  Bell,
  Clock,
  RefreshCw,
  Save,
  Send,
  ShieldAlert,
} from 'lucide-react';
import { api } from '../api/client';
import type {
  TelegramSettingsView,
  UpdateTelegramSettingsPayload,
} from '../api/types';
import { Badge, TableSkeleton } from '../components/ui';

interface TelegramPageProps {
  onNotify: (tone: 'ok' | 'err', text: string) => void;
}

const OFFLINE_PRESETS = [
  { secs: 30, label: '30 秒' },
  { secs: 60, label: '1 分钟' },
  { secs: 180, label: '3 分钟' },
  { secs: 300, label: '5 分钟' },
];

const TIMEZONE_OPTIONS = [
  { offset: 8, label: 'UTC+8 北京 / 香港 / 新加坡' },
  { offset: 9, label: 'UTC+9 东京 / 首尔' },
  { offset: 0, label: 'UTC+0 标准时间' },
  { offset: -5, label: 'UTC-5 美东标准' },
  { offset: -8, label: 'UTC-8 美西标准' },
];

const HOURS = Array.from({ length: 24 }, (_, h) => h);
const MINUTES = Array.from({ length: 60 }, (_, m) => m);
const REPORT_COUNT_OPTIONS = [1, 2, 3, 4] as const;
const DEFAULT_REPORT_TIMES: Record<number, string[]> = {
  1: ['21:00'],
  2: ['09:00', '21:00'],
  3: ['09:00', '15:00', '21:00'],
  4: ['08:00', '12:00', '18:00', '22:00'],
};

function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}

function formatTimeSlot(hour: number, minute: number): string {
  const h = Math.min(23, Math.max(0, Math.trunc(hour) || 0));
  const m = Math.min(59, Math.max(0, Math.trunc(minute) || 0));
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function parseTimeSlot(slot: string): { hour: number; minute: number } {
  const [rawH, rawM] = slot.split(':');
  const h = Number(rawH);
  const m = Number(rawM);
  return {
    hour: Number.isInteger(h) && h >= 0 && h <= 23 ? h : 21,
    minute: Number.isInteger(m) && m >= 0 && m <= 59 ? m : 0,
  };
}

function isWithinActiveWindow(hour: number, startHour: number, endHour: number): boolean {
  const h = ((hour % 24) + 24) % 24;
  const start = Math.min(23, Math.max(0, startHour));
  const end = Math.min(23, Math.max(0, endHour));
  if (start === end) return true;
  if (start < end) return h >= start && h < end;
  return h >= start || h < end;
}

function eventLabel(eventType: string): string {
  switch (eventType) {
    case 'test':
      return '测试消息';
    case 'offline':
      return '离线告警';
    case 'recovery':
      return '恢复上线';
    case 'listener_error':
      return '监听异常';
    case 'report':
      return '流量报告';
    case 'traffic_spike':
      return '流量突增';
    default:
      return eventType;
  }
}

function formatLogTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

export function TelegramPage({ onNotify }: TelegramPageProps) {
  const [data, setData] = useState<TelegramSettingsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [reporting, setReporting] = useState(false);

  const [enabled, setEnabled] = useState(false);
  const [botToken, setBotToken] = useState('');
  const [clearToken, setClearToken] = useState(false);
  const [chatId, setChatId] = useState('');
  const [timezoneOffset, setTimezoneOffset] = useState(8);
  const [scheduleEnabled, setScheduleEnabled] = useState(true);
  const [startHour, setStartHour] = useState(8);
  const [endHour, setEndHour] = useState(23);

  const [notifyOffline, setNotifyOffline] = useState(true);
  const [notifyRecovery, setNotifyRecovery] = useState(true);
  const [offlineSecs, setOfflineSecs] = useState(60);
  const [cooldownMins, setCooldownMins] = useState(60);
  const [notifyListenerError, setNotifyListenerError] = useState(true);

  const [notifyReport, setNotifyReport] = useState(true);
  const [reportTimes, setReportTimes] = useState<string[]>(['21:00']);

  const [notifySpike, setNotifySpike] = useState(false);
  const [spikeGb, setSpikeGb] = useState(50);

  const applyView = useCallback((view: TelegramSettingsView) => {
    setData(view);
    setEnabled(view.enabled);
    setChatId(view.chat_id);
    setTimezoneOffset(view.timezone_offset_hours);
    setScheduleEnabled(view.schedule_enabled);
    setStartHour(view.active_start_hour);
    setEndHour(view.active_end_hour);
    setNotifyOffline(view.notify_offline);
    setNotifyRecovery(view.notify_recovery);
    setOfflineSecs(view.offline_threshold_secs);
    setCooldownMins(view.alert_cooldown_mins);
    setNotifyListenerError(view.notify_listener_error);
    setNotifyReport(view.notify_daily_report);
    const nextTimes =
      Array.isArray(view.report_times) && view.report_times.length > 0
        ? view.report_times.slice(0, 4)
        : [hourLabel(view.report_hour ?? 21)];
    setReportTimes(nextTimes);
    setNotifySpike(view.notify_traffic_spike);
    setSpikeGb(view.traffic_spike_gb);
    setBotToken('');
    setClearToken(false);
  }, []);

  const loadSettings = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const view = await api.getTelegramSettings();
        applyView(view);
      } catch (err) {
        onNotify('err', err instanceof Error ? err.message : '加载通知配置失败');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [applyView, onNotify],
  );

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const handleReportCountChange = (nextCount: number) => {
    if (nextCount === reportTimes.length) return;
    const currentDefaults = DEFAULT_REPORT_TIMES[reportTimes.length];
    const isUsingDefaults =
      Boolean(currentDefaults) &&
      reportTimes.length === currentDefaults.length &&
      reportTimes.every((t, i) => t === currentDefaults[i]);

    if (isUsingDefaults) {
      setReportTimes([...DEFAULT_REPORT_TIMES[nextCount]]);
      return;
    }

    if (nextCount < reportTimes.length) {
      setReportTimes(reportTimes.slice(0, nextCount));
      return;
    }

    const next = [...reportTimes];
    const candidates = [
      ...DEFAULT_REPORT_TIMES[nextCount],
      '08:00',
      '09:00',
      '12:00',
      '15:00',
      '18:00',
      '21:00',
      '22:00',
      ...HOURS.map(hourLabel),
    ];
    for (const candidate of candidates) {
      if (next.length >= nextCount) break;
      if (!next.includes(candidate)) {
        next.push(candidate);
      }
    }
    setReportTimes(next);
  };

  const handleReportSlotChange = (index: number, hour: number, minute: number) => {
    const nextSlot = formatTimeSlot(hour, minute);
    setReportTimes((prev) => prev.map((item, idx) => (idx === index ? nextSlot : item)));
  };

  const hasDuplicateReportTimes = new Set(reportTimes).size !== reportTimes.length;

  const buildPayload = (): UpdateTelegramSettingsPayload => ({
    enabled,
    bot_token: botToken.trim() ? botToken.trim() : null,
    clear_bot_token: clearToken,
    chat_id: chatId.trim(),
    timezone_offset_hours: timezoneOffset,
    schedule_enabled: scheduleEnabled,
    active_start_hour: startHour,
    active_end_hour: endHour,
    notify_offline: notifyOffline,
    notify_recovery: notifyRecovery,
    offline_threshold_secs: Math.max(15, Number(offlineSecs) || 60),
    alert_cooldown_mins: Math.max(0, Number(cooldownMins) || 0),
    notify_listener_error: notifyListenerError,
    notify_daily_report: notifyReport,
    report_frequency: 'daily',
    report_hour: parseTimeSlot(reportTimes[0] ?? '21:00').hour,
    report_interval_hours: 12,
    report_times: reportTimes,
    notify_traffic_spike: notifySpike,
    traffic_spike_gb: Math.max(1, Number(spikeGb) || 50),
  });

  const handleSave = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (hasDuplicateReportTimes) {
      onNotify('err', '定时流量报告的推送时刻不能重复，请修改后再保存');
      return;
    }
    setSaving(true);
    try {
      const updated = await api.updateTelegramSettings(buildPayload());
      applyView(updated);
      onNotify('ok', 'Telegram 通知配置已保存');
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    try {
      const updated = await api.testTelegram({
        bot_token: botToken.trim() || undefined,
        chat_id: chatId.trim() || undefined,
      });
      setData(updated);
      onNotify('ok', '测试消息已发送到 Telegram，请查收');
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '测试发送失败');
      try {
        const refreshed = await api.getTelegramSettings();
        setData(refreshed);
      } catch {
        // Ignore follow-up refresh error
      }
    } finally {
      setTesting(false);
    }
  };

  const handleReportNow = async () => {
    if (hasDuplicateReportTimes) {
      onNotify('err', '定时流量报告的推送时刻不能重复，请修改后再保存');
      return;
    }
    setReporting(true);
    try {
      // Save any pending configuration edits cleanly before generating the report
      const saved = await api.updateTelegramSettings(buildPayload());
      applyView(saved);
      const updated = await api.sendTelegramReportNow();
      setData(updated);
      onNotify('ok', '即时流量报告已推送到 Telegram');
    } catch (err) {
      onNotify('err', err instanceof Error ? err.message : '发送报告失败');
      try {
        const refreshed = await api.getTelegramSettings();
        setData(refreshed);
      } catch {
        // Ignore follow-up refresh error
      }
    } finally {
      setReporting(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="space-y-5">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
            Telegram 通知
          </h1>
          <p className="mt-0.5 text-[13px] text-[var(--text-secondary)]">
            配置定向推送的 Telegram Bot、离线告警阈值、免打扰时间段与定时流量报告
          </p>
        </div>
        <TableSkeleton rows={4} cols={4} />
      </div>
    );
  }

  return (
    <form onSubmit={handleSave} className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
              Telegram 通知
            </h1>
            <Badge tone={enabled ? 'ok' : 'neutral'}>
              {enabled ? '推送已启用' : '推送未开启'}
            </Badge>
          </div>
          <p className="mt-0.5 text-[13px] text-[var(--text-secondary)]">
            仅向指定的个人 Telegram ID 定向私聊发送节点告警、端口异常与流量报告
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="rd-btn-secondary"
            disabled={testing}
            onClick={handleTest}
          >
            <Send className="h-3.5 w-3.5" strokeWidth={1.75} />
            {testing ? '发送中...' : '发送测试消息'}
          </button>
          <button
            type="button"
            className="rd-btn-secondary"
            disabled={reporting}
            onClick={handleReportNow}
          >
            <BarChart3 className="h-3.5 w-3.5" strokeWidth={1.75} />
            {reporting ? '推送中...' : '立即推送报告'}
          </button>
          <button
            type="submit"
            className="rd-btn-primary"
            disabled={saving}
          >
            <Save className="h-3.5 w-3.5" strokeWidth={1.75} />
            {saving ? '保存中...' : '保存配置'}
          </button>
        </div>
      </div>

      {/* Master enable + Bot credentials */}
      <section className="rd-surface p-5 space-y-4">
        <div
          style={{
            borderColor: enabled ? 'var(--accent)' : 'var(--border)',
            backgroundColor: enabled ? 'var(--accent-soft)' : 'var(--bg-canvas)',
          }}
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--r-sm)] border px-4 py-3"
        >
          <label className="flex items-center gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            <span>
              <span className="block text-[13.5px] font-semibold text-[var(--text-primary)]">
                启用后台自动推送通知
              </span>
              <span className="block text-[12px] text-[var(--text-secondary)]">
                开启后面板每 15 秒巡检一次节点心跳、监听异常与流量统计并按时间段推送。
              </span>
            </span>
          </label>
          {scheduleEnabled && (
            <span className="font-mono text-[12px] text-[var(--text-secondary)]">
              推送窗口：UTC{timezoneOffset >= 0 ? `+${timezoneOffset}` : timezoneOffset}{' '}
              {startHour === endHour
                ? '全天 24 小时'
                : `${hourLabel(startHour)} – ${hourLabel(endHour)}`}
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-[12.5px] font-medium text-[var(--text-primary)]">
                Telegram Bot Token
              </label>
              {data?.has_bot_token && !clearToken && (
                <button
                  type="button"
                  onClick={() => {
                    setClearToken(true);
                    setBotToken('');
                  }}
                  className="text-[11.5px] text-[var(--err)] hover:underline cursor-pointer"
                >
                  清空已存 Token
                </button>
              )}
              {clearToken && (
                <button
                  type="button"
                  onClick={() => setClearToken(false)}
                  className="text-[11.5px] text-[var(--accent-text)] hover:underline cursor-pointer"
                >
                  撤销清空
                </button>
              )}
            </div>
            <input
              type="password"
              autoComplete="off"
              className="rd-input font-mono"
              placeholder={
                clearToken
                  ? '保存后将清空 Bot Token'
                  : data?.has_bot_token
                    ? `已保存 (${data.bot_token_masked})，留空保持不变`
                    : '例如 7123456789:AAHxyz...'
              }
              value={botToken}
              onChange={(e) => {
                setClearToken(false);
                setBotToken(e.target.value);
              }}
            />
            <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
              从 @BotFather 获取；保存后接口仅返回脱敏掩码。
            </p>
          </div>

          <div>
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)] mb-1">
              个人 Telegram ID（定向接收）
            </label>
            <input
              autoComplete="off"
              className="rd-input font-mono"
              placeholder="例如 123456789"
              value={chatId}
              onChange={(e) => setChatId(e.target.value)}
            />
            <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
              私聊 @userinfobot 可查数字 ID；请先在 Telegram 里向你的 Bot 发送{' '}
              <code className="font-mono">/start</code>，否则 Bot 无法主动发消息给你。
            </p>
          </div>
        </div>
      </section>

      {/* Quiet Hours / Schedule */}
      <section className="rd-surface p-5 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.75} />
            <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
              通知时间段与免打扰设置
            </h2>
          </div>
          <label className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--text-primary)] cursor-pointer">
            <input
              type="checkbox"
              checked={scheduleEnabled}
              onChange={(e) => setScheduleEnabled(e.target.checked)}
              className="h-4 w-4 accent-[var(--accent)]"
            />
            启用推送时间段限制
          </label>
        </div>

        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
          <div>
            <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
              允许开始时刻
            </label>
            <select
              className="rd-input font-mono"
              disabled={!scheduleEnabled}
              value={startHour}
              onChange={(e) => setStartHour(Number(e.target.value))}
            >
              {HOURS.map((h) => (
                <option key={h} value={h}>
                  {hourLabel(h)}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
              允许结束时刻
            </label>
            <select
              className="rd-input font-mono"
              disabled={!scheduleEnabled}
              value={endHour}
              onChange={(e) => setEndHour(Number(e.target.value))}
            >
              {HOURS.map((h) => (
                <option key={h} value={h}>
                  {hourLabel(h)}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
              判定时区
            </label>
            <select
              className="rd-input"
              value={timezoneOffset}
              onChange={(e) => setTimezoneOffset(Number(e.target.value))}
            >
              {TIMEZONE_OPTIONS.map((tz) => (
                <option key={tz.offset} value={tz.offset}>
                  {tz.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <p className="text-[11.5px] text-[var(--text-muted)]">
          {scheduleEnabled
            ? startHour === endHour
              ? '开始与结束时刻相同，表示全天 24 小时均允许发送。'
              : startHour < endHour
                ? `仅在每天 ${hourLabel(startHour)} 至 ${hourLabel(endHour)} 之间触发推送，其余夜间时段自动静音；若节点整夜仍未恢复，将在窗口打开时自动补发告警。`
                : `支持跨午夜时段：仅在 ${hourLabel(startHour)} 至次日 ${hourLabel(endHour)} 之间触发推送。`
            : '已关闭时间段限制，告警与报告将在任意时刻触发。'}
        </p>
      </section>

      {/* Alert & Report Rules */}
      <section className="rd-surface p-5 space-y-5">
        <div className="flex items-center gap-2">
          <Bell className="h-4 w-4 text-[var(--ok)]" strokeWidth={1.75} />
          <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
            通知类型与发送频率
          </h2>
        </div>

        {/* 1. Node offline & recovery */}
        <div
          style={{ borderColor: 'var(--border)' }}
          className="rounded-[var(--r-sm)] border p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={notifyOffline}
                onChange={(e) => setNotifyOffline(e.target.checked)}
                className="h-4 w-4 accent-[var(--accent)]"
              />
              <span>
                <span className="block text-[13px] font-semibold text-[var(--text-primary)]">
                  节点离线告警
                </span>
                <span className="block text-[11.5px] text-[var(--text-muted)]">
                  节点失联超过设定时长后通知（未曾上线过的新节点不会误报）。
                </span>
              </span>
            </label>

            <label className="flex items-center gap-2 text-[12.5px] text-[var(--text-primary)] cursor-pointer">
              <input
                type="checkbox"
                checked={notifyRecovery}
                onChange={(e) => setNotifyRecovery(e.target.checked)}
                className="h-4 w-4 accent-[var(--accent)]"
              />
              节点恢复上线时补发恢复通知
            </label>
          </div>

          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <div>
              <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                离线多久启用通知（秒）
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="number"
                  min={15}
                  max={86400}
                  disabled={!notifyOffline}
                  className="rd-input w-28 font-mono"
                  value={offlineSecs}
                  onChange={(e) => setOfflineSecs(Number(e.target.value))}
                />
                <div className="flex flex-wrap gap-1">
                  {OFFLINE_PRESETS.map((preset) => {
                    const active = offlineSecs === preset.secs;
                    return (
                      <button
                        key={preset.secs}
                        type="button"
                        disabled={!notifyOffline}
                        onClick={() => setOfflineSecs(preset.secs)}
                        style={{
                          backgroundColor: active
                            ? 'var(--accent-soft)'
                            : 'var(--bg-muted)',
                          color: active
                            ? 'var(--accent-soft-fg)'
                            : 'var(--text-secondary)',
                          borderColor: active ? 'var(--accent)' : 'var(--border)',
                        }}
                        className="rounded-[var(--r-sm)] border px-2 py-1 text-[11.5px] font-mono cursor-pointer disabled:opacity-50"
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <div>
              <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                持续离线重复提醒间隔（分钟，0 = 仅提醒一次）
              </label>
              <input
                type="number"
                min={0}
                max={1440}
                disabled={!notifyOffline}
                className="rd-input w-40 font-mono"
                value={cooldownMins}
                onChange={(e) => setCooldownMins(Number(e.target.value))}
              />
            </div>
          </div>
        </div>

        {/* 2. Listener errors */}
        <div
          style={{ borderColor: 'var(--border)' }}
          className="rounded-[var(--r-sm)] border p-4"
        >
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={notifyListenerError}
              onChange={(e) => setNotifyListenerError(e.target.checked)}
              className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
            />
            <span>
              <span className="block text-[13px] font-semibold text-[var(--text-primary)]">
                端口监听异常告警
              </span>
              <span className="block text-[11.5px] text-[var(--text-muted)]">
                当入口端口或 IX 中继端口被宿主机占用、权限不足或绑定失败时立即通知。
              </span>
            </span>
          </label>
        </div>

        {/* 3. Scheduled traffic report */}
        <div
          style={{ borderColor: 'var(--border)' }}
          className="rounded-[var(--r-sm)] border p-4 space-y-3.5"
        >
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={notifyReport}
              onChange={(e) => setNotifyReport(e.target.checked)}
              className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
            />
            <span>
              <span className="block text-[13px] font-semibold text-[var(--text-primary)]">
                定时流量报告
              </span>
              <span className="block text-[11.5px] text-[var(--text-muted)]">
                汇总在线/离线节点、活跃连接数、本周期新增流量、累计总流量与规则流量 Top 5 排行（每天最多推送 4 次）。
              </span>
            </span>
          </label>

          <div className="space-y-3">
            <div>
              <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1.5">
                每日推送次数（最多 4 次）
              </label>
              <div className="flex flex-wrap gap-1.5">
                {REPORT_COUNT_OPTIONS.map((count) => {
                  const active = reportTimes.length === count;
                  return (
                    <button
                      key={count}
                      type="button"
                      disabled={!notifyReport}
                      onClick={() => handleReportCountChange(count)}
                      style={{
                        backgroundColor: active
                          ? 'var(--accent-soft)'
                          : 'var(--bg-muted)',
                        color: active
                          ? 'var(--accent-soft-fg)'
                          : 'var(--text-secondary)',
                        borderColor: active ? 'var(--accent)' : 'var(--border)',
                      }}
                      className="rounded-[var(--r-sm)] border px-3 py-1.5 text-[12px] font-medium cursor-pointer disabled:opacity-50"
                    >
                      {count} 次/天
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1.5">
                通知时间维护（24 小时制 HH:MM）
              </label>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {(() => {
                  const slotCounts = new Map<string, number>();
                  for (const t of reportTimes) {
                    slotCounts.set(t, (slotCounts.get(t) ?? 0) + 1);
                  }
                  return reportTimes.map((slot, idx) => {
                    const { hour, minute } = parseTimeSlot(slot);
                    const isDuplicate = (slotCounts.get(slot) ?? 0) > 1;
                    const outsideActiveWindow =
                      notifyReport &&
                      scheduleEnabled &&
                      !isWithinActiveWindow(hour, startHour, endHour);

                    return (
                      <div
                        key={idx}
                        style={{
                          borderColor: isDuplicate
                            ? 'var(--err)'
                            : outsideActiveWindow
                              ? 'var(--warn)'
                              : 'var(--border)',
                          backgroundColor: 'var(--bg-canvas)',
                        }}
                        className="rounded-[var(--r-sm)] border p-3 space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[12px] font-medium text-[var(--text-primary)]">
                            第 {idx + 1} 次
                          </span>
                          {isDuplicate ? (
                            <span className="text-[11px] font-medium text-[var(--err)]">
                              推送时刻重复，请调整
                            </span>
                          ) : outsideActiveWindow ? (
                            <span className="text-[11px] font-medium text-[var(--warn-soft-fg)]">
                              处于免打扰时段，该时刻将跳过
                            </span>
                          ) : (
                            <span className="font-mono text-[11px] text-[var(--text-muted)]">
                              {slot}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <select
                            aria-label={`第 ${idx + 1} 次小时`}
                            className="rd-input font-mono flex-1"
                            disabled={!notifyReport}
                            value={hour}
                            onChange={(e) =>
                              handleReportSlotChange(idx, Number(e.target.value), minute)
                            }
                          >
                            {HOURS.map((h) => (
                              <option key={h} value={h}>
                                {String(h).padStart(2, '0')} 时
                              </option>
                            ))}
                          </select>
                          <span className="font-mono text-[13px] font-semibold text-[var(--text-secondary)]">
                            :
                          </span>
                          <select
                            aria-label={`第 ${idx + 1} 次分钟`}
                            className="rd-input font-mono flex-1"
                            disabled={!notifyReport}
                            value={minute}
                            onChange={(e) =>
                              handleReportSlotChange(idx, hour, Number(e.target.value))
                            }
                          >
                            {MINUTES.map((m) => (
                              <option key={m} value={m}>
                                {String(m).padStart(2, '0')} 分
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>
            </div>

            <p className="text-[11.5px] text-[var(--text-muted)]">
              {notifyReport
                ? `每天按 UTC${timezoneOffset >= 0 ? `+${timezoneOffset}` : timezoneOffset} 共推送 ${reportTimes.length} 次：${[...reportTimes].sort().join('、')}（保存时自动按时间升序排列）。`
                : `定时流量报告当前已关闭；开启后将按以上 ${reportTimes.length} 个时刻推送。`}
            </p>
          </div>
        </div>

        {/* 4. Traffic spike alert */}
        <div
          style={{ borderColor: 'var(--border)' }}
          className="rounded-[var(--r-sm)] border p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={notifySpike}
                onChange={(e) => setNotifySpike(e.target.checked)}
                className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
              />
              <span>
                <span className="block text-[13px] font-semibold text-[var(--text-primary)]">
                  单日流量突增预警
                </span>
                <span className="block text-[11.5px] text-[var(--text-muted)]">
                  当日新增双向总流量达到设定阈值时触发告警（每天最多提醒一次，防止大流量跑飞）。
                </span>
              </span>
            </label>

            <div className="flex items-center gap-2">
              <span className="text-[12px] text-[var(--text-secondary)]">单日阈值</span>
              <input
                type="number"
                min={1}
                disabled={!notifySpike}
                className="rd-input w-24 font-mono"
                value={spikeGb}
                onChange={(e) => setSpikeGb(Number(e.target.value))}
              />
              <span className="text-[12px] font-mono text-[var(--text-secondary)]">GB</span>
            </div>
          </div>
        </div>
      </section>

      {/* Recent Delivery Logs */}
      <section className="rd-surface overflow-hidden">
        <div
          style={{ borderColor: 'var(--border)' }}
          className="flex items-center justify-between border-b px-4 py-2.5"
        >
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-[var(--accent)]" strokeWidth={1.75} />
            <h2 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
              最近推送记录 ({data?.logs.length ?? 0})
            </h2>
          </div>
          <button
            type="button"
            onClick={() => loadSettings(true)}
            className="inline-flex items-center gap-1 rounded-[var(--r-sm)] px-2 py-1 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <RefreshCw className="h-3 w-3" strokeWidth={1.75} />
            刷新记录
          </button>
        </div>

        {!data || data.logs.length === 0 ? (
          <div className="px-4 py-8 text-center text-[12.5px] text-[var(--text-muted)]">
            尚无推送记录；填入 Bot Token 与 Telegram ID 后可点击右上角「发送测试消息」。
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[12.5px]">
              <thead>
                <tr
                  style={{
                    borderColor: 'var(--border)',
                    color: 'var(--text-muted)',
                  }}
                  className="border-b text-[11.5px]"
                >
                  <th className="px-4 py-2 font-medium">时间</th>
                  <th className="px-3 py-2 font-medium">类型</th>
                  <th className="px-3 py-2 font-medium">状态</th>
                  <th className="px-4 py-2 font-medium">摘要 / 详情</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                {data.logs.map((entry) => (
                  <tr key={entry.id} className="hover:bg-[var(--bg-muted)]/60">
                    <td className="px-4 py-2.5 whitespace-nowrap font-mono text-[11.5px] text-[var(--text-secondary)] tabular">
                      {formatLogTime(entry.created_at)}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <Badge tone="neutral">{eventLabel(entry.event_type)}</Badge>
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <Badge tone={entry.status === 'ok' ? 'ok' : 'err'}>
                        {entry.status === 'ok' ? '成功' : '失败'}
                      </Badge>
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="text-[var(--text-primary)]">{entry.summary}</div>
                      {entry.error && (
                        <div className="mt-0.5 font-mono text-[11.5px] text-[var(--err)]">
                          {entry.error}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </form>
  );
}
