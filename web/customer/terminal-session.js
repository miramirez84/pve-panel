import { Terminal } from '/vendor/xterm/lib/xterm.mjs';
import { FitAddon } from '/vendor/xterm-fit/addon-fit.mjs';

export function mountTerminal(view, vmid, onStatus) {
  const terminal = new Terminal({
    cursorBlink: true, scrollback: 1500, fontSize: 14,
    fontFamily: '"eGeek Terminal Mono", Cascadia Mono, Consolas, monospace',
    theme: { background: '#101923', foreground: '#e2eaf4', cursor: '#77b6ff' },
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(view);

  const url = new URL(`/api/terminal/${vmid}`, location.origin);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const encoder = new TextEncoder();
  let disposed = false;
  let receivedOutput = false;
  const send = (data) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(data);
  };
  const sendSize = ({ cols, rows }) => send(JSON.stringify({ cols, rows }));
  const resize = new ResizeObserver(() => fit.fit());
  resize.observe(view);
  terminal.onResize(sendSize);
  terminal.onData((data) => send(encoder.encode(data)));
  socket.addEventListener('open', () => {
    if (disposed) return;
    fit.fit();
    sendSize(terminal);
    terminal.focus();
  });
  socket.addEventListener('message', ({ data }) => {
    if (disposed) return;
    if (!receivedOutput) onStatus('connected');
    receivedOutput = true;
    terminal.write(new Uint8Array(data));
  });
  socket.addEventListener('close', () => {
    if (!disposed) onStatus(receivedOutput ? 'closed' : 'failed');
    close();
  });

  function close() {
    if (disposed) return;
    disposed = true;
    resize.disconnect();
    terminal.dispose();
    if (socket.readyState < WebSocket.CLOSING) socket.close();
  }
  return close;
}
