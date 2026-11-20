'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const syntheticOnly = process.mas || process.argv.includes('--ks-synthetic-only');

const brokerPortArg = process.argv.find((arg) => arg.startsWith('--ks-desktop-broker-port='));
const brokerBridge = brokerPortArg ? {
  broker: {
    listAgents: () => ipcRenderer.invoke('ks-broker:listAgents'),
    registerAgent: (name) => ipcRenderer.invoke('ks-broker:registerAgent', name),
    revokeAgent: (agentId) => ipcRenderer.invoke('ks-broker:revokeAgent', agentId),
    listRequests: () => ipcRenderer.invoke('ks-broker:listRequests'),
    approvalStatus: () => ipcRenderer.invoke('ks-broker:approvalStatus'),
    deny: (id) => ipcRenderer.invoke('ks-broker:deny', id),
    revokeRequest: (id) => ipcRenderer.invoke('ks-broker:revokeRequest', id),
    approve: (payload) => ipcRenderer.invoke('ks-broker:approve', payload),
    beginApproval: (payload) => ipcRenderer.invoke('ks-broker:beginApproval', payload),
    invalidateApprovals: () => ipcRenderer.invoke('ks-broker:invalidateApprovals'),
    pinApprovalPasskey: (payload) => ipcRenderer.invoke('ks-broker:pinApprovalPasskey', payload),
    onChanged: (cb) => {
      const listener = () => cb();
      ipcRenderer.on('ks-broker:changed', listener);
      return () => ipcRenderer.removeListener('ks-broker:changed', listener);
    },
  },
} : {};

contextBridge.exposeInMainWorld('keyshieldDesktop', Object.freeze({
  ...brokerBridge,
  isDesktop: true,
  platform: process.platform,
  syntheticOnly: Boolean(syntheticOnly),
  apiBase: syntheticOnly ? '' : String(process.env.KS_DESKTOP_API_URL || '').trim(),
  live: !syntheticOnly && process.env.KS_DESKTOP_LIVE === '1',
  promptTouchID: (reason) => ipcRenderer.invoke('ks-touch-id', reason || 'Unlock KeyShield'),
  notify: (payload) => ipcRenderer.send('ks-feedback', payload || {}),
  focusMainWindow: () => ipcRenderer.send('ks-focus-main'),
  openExternal: (url) => ipcRenderer.send('ks-open-external', String(url || '')),
  writeText: (text) => ipcRenderer.invoke('ks-clipboard-write', String(text || '')),
  revealLog: () => ipcRenderer.invoke('ks-reveal-log'),
  getDiagnostics: () => ipcRenderer.invoke('ks-diagnostics'),
  retry: () => ipcRenderer.send('ks-retry'),
  quit: () => ipcRenderer.send('ks-quit'),
}));
