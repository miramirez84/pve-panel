import { Terminal } from '/vendor/xterm/lib/xterm.mjs';
import { FitAddon } from '/vendor/xterm-fit/addon-fit.mjs';
import { getLanguage } from '/shared/i18n.js?v=20261222-terminal-2';

const spanish = getLanguage() === 'es';
document.documentElement.lang = spanish ? 'es' : 'en';
const status = document.getElementById('status');
const disconnect = document.getElementById('disconnect');
disconnect.textContent = spanish ? 'Desconectar' : 'Disconnect';
const vmid = new URL(location.href).searchParams.get('vmid');

if (!/^\d+$/.test(vmid ?? '')) {
  status.textContent = spanish ? 'Servidor inválido' : 'Invalid server';
  disconnect.disabled = true;
} else {
  const view = document.getElementById('terminal');
  const terminal = new Terminal({ cursorBlink: true, scrollback: 1500 });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(view);
  const url = new URL(`/api/terminal/${vmid}`, location.origin);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const encoder = new TextEncoder();
  function send(data) {
    if (socket.readyState === WebSocket.OPEN) socket.send(data);
  }
  const resize = new ResizeObserver(() => fit.fit());
  resize.observe(view);
  terminal.onResize(({ cols, rows }) => send(JSON.stringify({ cols, rows })));
  terminal.onData((data) => send(encoder.encode(data)));
  socket.addEventListener('open', () => {
    fit.fit();
    send(JSON.stringify({ cols: terminal.cols, rows: terminal.rows }));
    terminal.focus();
  });
  socket.addEventListener('message', ({ data }) => {
    status.textContent = spanish ? 'Terminal Linux' : 'Linux terminal';
    terminal.write(new Uint8Array(data));
  });
  socket.addEventListener('close', () => {
    status.textContent = spanish ? 'Sesión cerrada' : 'Session closed';
    disconnect.disabled = true;
    resize.disconnect();
  });
  disconnect.addEventListener('click', () => socket.close());
  window.addEventListener('pagehide', () => socket.close());
  status.textContent = spanish ? 'Conectando…' : 'Connecting…';
}
