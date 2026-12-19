import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Plus, Shield, X } from 'lucide-react';
import type { NetworkInterfaceItem, OaRobotSecurityConfig } from '../types/desktop';
import { IconButton, ChipToggle, CopyButton } from './Controls';

export function generateLocalCallbackSecret(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `wv_cb_${hex}`;
}

export function previewExtractedToken(rawUrlOrToken: string): string {
  const s = rawUrlOrToken.trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) {
    return s.length <= 6 ? '****' : `${s.slice(0, 2)}****${s.slice(-4)}`;
  }
  try {
    const u = new URL(s);
    for (const key of ['token', 'robotToken', 'robot_token', 'key', 'access_token', 'webhookToken']) {
      const v = u.searchParams.get(key)?.trim();
      if (v) return v.length <= 6 ? '****' : `${v.slice(0, 2)}****${v.slice(-4)}`;
    }
    const segs = u.pathname.split('/').filter(Boolean);
    const tail = segs[segs.length - 1] || '';
    if (tail && tail.length >= 8 && !/^(send|sendmsg|webhook|callback)$/i.test(tail)) {
      return `${tail.slice(0, 2)}****${tail.slice(-4)}`;
    }
    return '';
  } catch {
    return '';
  }
}

interface OaRobotFieldsProps {
  networkInterfaces: NetworkInterfaceItem[];
  webhookUrl: string;
  hasSavedWebhookToken: boolean;
  savedWebhookUrlMasked?: string;
  webhookInherited?: boolean;
  security: OaRobotSecurityConfig;
  signSecret: string;
  hasSavedSignSecret: boolean;
  signInherited?: boolean;
  onChangeWebhookUrl: (v: string) => void;
  onChangeSecurity: (next: OaRobotSecurityConfig) => void;
  onChangeSignSecret: (v: string) => void;
}

export function CallbackInfo({
  url,
  id,
  secret,
  hasSecret,
  maskedSecret,
  individual,
}: {
  url: string;
  id?: string;
  secret?: string;
  hasSecret?: boolean;
  maskedSecret?: string;
  individual?: boolean;
}) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const configured = Boolean(secret || hasSecret || individual);
  const displayValue = secret
    ? secret
    : configured
      ? (maskedSecret || '已配置（出于安全不在界面显示明文）')
      : '尚未配置密钥';

  async function handleCopyFromMain() {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    try {
      const ok = await window.chatDevDesktop.copyOaSecret(id);
      setCopyState(ok ? 'copied' : 'error');
    } catch {
      setCopyState('error');
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setCopyState('idle');
    }, 2400);
  }

  return (
    <div className="stack-sm">
      <div className="field">
        <label>OA 外部回调 URL</label>
        <div className="row">
          <input readOnly value={url} className="mono" style={{ flex: 1 }} />
          <CopyButton text={url} label="复制 URL" />
        </div>
      </div>
      <div className="field">
        <label>外部回调 Secret · {individual ? '独立密钥' : secret ? '已生成，保存后共用' : 'OA 共用密钥'}</label>
        <div className="row">
          <input readOnly value={displayValue} className="mono" style={{ flex: 1 }} />
          {secret ? (
            <CopyButton text={secret} label="复制 Secret" />
          ) : (
            <button
              type="button"
              className="btn btn-sm"
              disabled={!configured}
              onClick={() => { void handleCopyFromMain(); }}
            >
              {copyState === 'copied' ? <Check size={12} /> : <Copy size={12} />}
              {copyState === 'copied' ? '已复制（60s 后自动清空）' : copyState === 'error' ? '复制失败' : '复制 Secret'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function OaRobotFields({networkInterfaces, webhookUrl, hasSavedWebhookToken, savedWebhookUrlMasked,
  webhookInherited, security, signSecret, hasSavedSignSecret, signInherited,
  onChangeWebhookUrl, onChangeSecurity, onChangeSignSecret}: OaRobotFieldsProps) {
  const [kwInput, setKwInput] = useState('');
  const [ipInput, setIpInput] = useState('');
  const extractedTokenMask = previewExtractedToken(webhookUrl);
  const lanIps = networkInterfaces.filter((n) => n.address !== '127.0.0.1');

  const addKeyword = () => {
    const kw = kwInput.trim().slice(0, 10);
    if (!kw || security.keywords.length >= 10 || security.keywords.includes(kw)) return;
    onChangeSecurity({ ...security, keywordEnabled: true, keywords: [...security.keywords, kw] });
    setKwInput('');
  };

  const addIp = (ipVal?: string) => {
    const ip = (ipVal ?? ipInput).trim();
    if (!ip || security.ipWhitelist.length >= 10 || security.ipWhitelist.includes(ip)) return;
    onChangeSecurity({ ...security, ipWhitelistEnabled: true, ipWhitelist: [...security.ipWhitelist, ip] });
    if (!ipVal) setIpInput('');
  };

  return (
    <div className="stack">
      {/* 3.2 安全设置（1:1 对齐 OA 后台截图：自定义关键词 / IP 白名单 / 签名校验） */}
      <div className="card">
        <div className="card-header">
          <span className="card-title" style={{ fontSize: 13 }}>
            <Shield size={14} /> 安全设置
          </span>
          <span className="muted" style={{ fontSize: 11.5 }}>与 OA 后台一致，至少选择一种</span>
        </div>
        <div className="card-body stack-sm">
          <div className="row-wrap">
            <ChipToggle
              selected={security.signEnabled}
              label="签名校验"
              onClick={() => onChangeSecurity({ ...security, signEnabled: !security.signEnabled })}
            />
            <ChipToggle
              selected={security.ipWhitelistEnabled}
              label="IP 白名单"
              onClick={() => onChangeSecurity({ ...security, ipWhitelistEnabled: !security.ipWhitelistEnabled })}
            />
            <ChipToggle
              selected={security.keywordEnabled}
              label="自定义关键词"
              onClick={() => onChangeSecurity({ ...security, keywordEnabled: !security.keywordEnabled })}
            />
          </div>
          <div className="muted" style={{ fontSize: 11.5 }}>
            仅「签名校验」由本机在发送消息时自动加签；「自定义关键词」与「IP 白名单」用于对照记录 OA 后台配置，不会在本机拦截入站或自动改写回复。
          </div>

          {!security.keywordEnabled && !security.ipWhitelistEnabled && !security.signEnabled && (
            <div className="alert warn" style={{ padding: '8px 12px', fontSize: 12 }}>
              OA 后台要求至少选择一种安全设置。
            </div>
          )}

          {/* 自定义关键词 */}
          {security.keywordEnabled && (
            <div style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border)' }} className="stack-sm">
              <div className="row-between">
                <strong style={{ fontSize: 12.5 }}>自定义关键词</strong>
                <span className="muted" style={{ fontSize: 11.5 }}>{security.keywords.length}/10</span>
              </div>
              <div className="row-wrap">
                {security.keywords.map((kw) => (
                  <span key={kw} className="pill info">
                    {kw}
                    <IconButton compact icon={X} label="移除关键词" onClick={() => onChangeSecurity({ ...security, keywords: security.keywords.filter((x) => x !== kw) })} />
                  </span>
                ))}
              </div>
              <div className="row">
                <input
                  value={kwInput}
                  maxLength={10}
                  onChange={(e) => setKwInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addKeyword(); } }}
                  placeholder="输入关键词，最多 10 个字符"
                  style={{ flex: 1 }}
                />
                <button type="button" className="btn btn-sm" disabled={security.keywords.length >= 10} onClick={addKeyword}>
                  <Plus size={12} /> 添加
                </button>
              </div>
            </div>
          )}

          {/* IP 白名单（自动带出本机探测到的 IP 供一键点选与复制贴去 OA 后台！） */}
          {security.ipWhitelistEnabled && (
            <div style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border)' }} className="stack-sm">
              <div className="row-between">
                <strong style={{ fontSize: 12.5 }}>IP 白名单</strong>
                <span className="muted" style={{ fontSize: 11.5 }}>{security.ipWhitelist.length}/10</span>
              </div>
              {lanIps.length > 0 && (
                <div className="row-wrap" style={{ fontSize: 12 }}>
                  <span className="muted">本机探测 IP：</span>
                  {lanIps.slice(0, 3).map((ni) => (
                    <span key={ni.address} className="row" style={{ gap: 4 }}>
                      <button type="button" className="btn btn-sm" onClick={() => addIp(ni.address)}>
                        + {ni.address}
                      </button>
                      <CopyButton text={ni.address} label="复制" />
                    </span>
                  ))}
                </div>
              )}
              <div className="row-wrap">
                {security.ipWhitelist.map((ip) => (
                  <span key={ip} className="pill info mono">
                    {ip}
                    <IconButton compact icon={X} label="移除 IP" onClick={() => onChangeSecurity({ ...security, ipWhitelist: security.ipWhitelist.filter((x) => x !== ip) })} />
                  </span>
                ))}
              </div>
              <div className="row">
                <input
                  value={ipInput}
                  onChange={(e) => setIpInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addIp(); } }}
                  placeholder="输入 IP 地址或地址段，如 123.12.1.* 或 12.1.1.4"
                  className="mono"
                  style={{ flex: 1, fontSize: 12.5 }}
                />
                <button type="button" className="btn btn-sm" disabled={security.ipWhitelist.length >= 10} onClick={() => addIp()}>
                  <Plus size={12} /> 添加
                </button>
              </div>
            </div>
          )}

          {/* 签名校验 */}
          {security.signEnabled && (
            <div style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg-subtle)', border: '1px solid var(--border)' }} className="field">
              <label>
                签名校验密钥
                {signInherited && <span className="pill info" style={{ marginLeft: 8 }}>继承全局密钥配置</span>}
                {!signInherited && hasSavedSignSecret && !signSecret && <span className="pill ok" style={{ marginLeft: 8 }}>已保存原密钥</span>}
              </label>
              <div className="row">
                <input
                  type="text"
                  className="mono"
                  style={{ flex: 1 }}
                  value={signSecret}
                  onChange={(e) => onChangeSignSecret(e.target.value)}
                  placeholder={hasSavedSignSecret ? '已保存签名密钥，留空保持不变' : '从 OA 后台「签名校验」处复制粘贴'}
                />
                {signSecret && <CopyButton text={signSecret} label="复制签名密钥" />}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 3.3 创建机器人完成后回填 OA 生成的 Webhook 地址（自动提取 Token） */}
      <div className="card">
        <div className="card-header">
          <span className="card-title" style={{ fontSize: 13 }}>
            机器人 Webhook 地址
            {webhookInherited && <span className="pill info">继承全局密钥配置</span>}
            {!webhookInherited && hasSavedWebhookToken && !webhookUrl && <span className="pill ok">已保存 Token</span>}
          </span>
        </div>
        <div className="card-body stack-sm">
          <div className="field">
            <label>粘贴完整 Webhook 地址或 Token</label>
            <div className="row">
              <input
                value={webhookUrl}
                onChange={(e) => onChangeWebhookUrl(e.target.value)}
                placeholder={
                  savedWebhookUrlMasked
                    ? `已保存：${savedWebhookUrlMasked}，留空保持不变`
                    : (hasSavedWebhookToken ? '已保存原 Token，留空保持不变' : '粘贴 OA 后台生成的 Webhook 地址，留空则在首次回调时自动学习')
                }
                style={{ flex: 1, fontFamily: 'var(--font-mono)', fontSize: 12.5 }}
              />
              {webhookUrl && <CopyButton text={webhookUrl} label="复制 Webhook" />}
            </div>
          </div>
          {/^https?:\/\//i.test(webhookUrl.trim()) && extractedTokenMask && (
            <div className="alert info" style={{ padding: '7px 11px', fontSize: 12 }}>
              已自动识别机器人 Token：<span className="mono"><strong>{extractedTokenMask}</strong></span>，保存后将脱敏存储。
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
