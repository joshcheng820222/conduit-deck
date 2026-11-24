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
  TelegramReportFrequency,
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

function hourLabel(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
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
  const [reportFreq, setReportFreq] = useState<TelegramReportFrequency>('daily');
  const [reportHour, setReportHour] = useState(21);
  const [reportIntervalHours, setReportIntervalHours] = useState(12);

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
    setReportFreq(view.report_frequency);
    setReportHour(view.report_hour);
    setReportIntervalHours(view.report_interval_hours);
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
    report_frequency: reportFreq,
    report_hour: reportHour,
    report_interval_hours: Math.min(24, Math.max(1, Number(reportIntervalHours) || 12)),
    notify_traffic_spike: notifySpike,
    traffic_spike_gb: Math.max(1, Number(spikeGb) || 50),
  });

  const handleSave = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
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
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border px-4 py-3"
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
                  className="text-[11.5px] text-[var(--accent)] hover:underline cursor-pointer"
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
          className="rounded-md border p-4 space-y-3"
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
                        className="rounded border px-2 py-1 text-[11.5px] font-mono cursor-pointer disabled:opacity-50"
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
          className="rounded-md border p-4"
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
          className="rounded-md border p-4 space-y-3"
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
                汇总在线/离线节点、活跃连接数、本周期新增流量、累计总流量与规则流量 Top 5 排行。
              </span>
            </span>
          </label>

          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <div>
              <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                发送频率
              </label>
              <select
                className="rd-input"
                disabled={!notifyReport}
                value={reportFreq}
                onChange={(e) =>
                  setReportFreq(e.target.value as TelegramReportFrequency)
                }
              >
                <option value="daily">每日定时发送</option>
                <option value="weekly">每周一发送周报</option>
                <option value="interval_hours">每隔 N 小时发送一次</option>
              </select>
            </div>

            {reportFreq === 'interval_hours' ? (
              <div>
                <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                  间隔小时数（1–24 小时）
                </label>
                <input
                  type="number"
                  min={1}
                  max={24}
                  disabled={!notifyReport}
                  className="rd-input font-mono"
                  value={reportIntervalHours}
                  onChange={(e) => setReportIntervalHours(Number(e.target.value))}
                />
              </div>
            ) : (
              <div>
                <label className="block text-[12px] font-medium text-[var(--text-secondary)] mb-1">
                  推送时刻（需落在允许时间段内）
                </label>
                <select
                  className="rd-input font-mono"
                  disabled={!notifyReport}
                  value={reportHour}
                  onChange={(e) => setReportHour(Number(e.target.value))}
                >
                  {HOURS.map((h) => (
                    <option key={h} value={h}>
                      {hourLabel(h)}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        </div>

        {/* 4. Traffic spike alert */}
        <div
          style={{ borderColor: 'var(--border)' }}
          className="rounded-md border p-4 space-y-3"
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
            className="inline-flex items-center gap-1 rounded px-2 py-1 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-muted)] hover:text-[var(--text-primary)] cursor-pointer"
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
