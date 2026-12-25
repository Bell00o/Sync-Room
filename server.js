// SyncRoom — سيرفر Node.js من غير أي اعتماديات خارجية.
// التشغيل: node server.js   (المنفذ من متغير PORT أو 3000)
// الإشارات والمزامنة عبر HTTP POST + Server-Sent Events (SSE)،
// والصوت وفيديو المضيف عبر WebRTC مباشرة بين الأجهزة (Mesh, حد أقصى 3).
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const MAX_PEOPLE = 3;
const rooms = new Map(); // code -> room

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // من غير حروف ملخبطه
function makeCode() {
  let code;
  do {
    code = Array.from({ length: 6 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
  } while (rooms.has(code));
  return code;
}
const uid = () => crypto.randomBytes(8).toString('hex');
const secret = () => crypto.randomBytes(24).toString('hex');

function newRoom() {
  const room = {
    code: makeCode(),
    createdAt: Date.now(),
    participants: new Map(), // id -> participant
    playback: { playing: false, position: 0, rate: 1, startAt: 0, seq: 0, by: null },
    hostFile: null,
  };
  rooms.set(room.code, room);
  return room;
}

function publicState(room) {
  return {
    code: room.code,
    hostFile: room.hostFile,
    playback: room.playback,
    serverTime: Date.now(),
    participants: [...room.participants.values()].map(p => ({
      id: p.id, name: p.name, isHost: p.isHost, mic: p.mic,
      ready: p.ready, hasFile: p.hasFile, connected: !!p.res,
    })),
  };
}

function sseSend(p, event, data) {
  if (!p.res) return;
  try { p.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (_) {}
}
function broadcast(room) {
  const state = publicState(room);
  for (const p of room.participants.values()) sseSend(p, 'state', state);
}

function addParticipant(room, name, isHost) {
  const p = {
    id: uid(), secret: secret(),
    name: String(name || 'ضيف').slice(0, 30),
    isHost: !!isHost, mic: 'muted', ready: false, hasFile: false,
    res: null, lastSeen: Date.now(),
  };
  room.participants.set(p.id, p);
  return p;
}

function removeParticipant(room, id) {
  const p = room.participants.get(id);
  if (!p) return;
  if (p.res) { try { p.res.end(); } catch (_) {} }
  room.participants.delete(id);
  if (p.isHost && room.participants.size) {
    // ترقية أقدم مشارك لمضيف
    room.participants.values().next().value.isHost = true;
    room.hostFile = null;
  }
  if (!room.participants.size) rooms.delete(room.code);
  else broadcast(room);
}

// تنظيف الغرف والمشاركين المنقطعين من زمان
setInterval(() => {
  const now = Date.now();
  for (const room of [...rooms.values()]) {
    for (const p of [...room.participants.values()]) {
      if (!p.res && now - p.lastSeen > 30 * 60_000) removeParticipant(room, p.id);
    }
    if (rooms.has(room.code) && now - room.createdAt > 12 * 3600_000) {
      for (const p of room.participants.values()) if (p.res) { try { p.res.end(); } catch (_) {} }
      rooms.delete(room.code);
    }
  }
}, 30_000).unref();

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 512 * 1024) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (_) { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

function auth(room, pid, sec) {
  const p = room && room.participants.get(pid);
  return (p && sec && crypto.timingSafeEqual(Buffer.from(p.secret), Buffer.from(String(sec).padEnd(p.secret.length).slice(0, p.secret.length)))) ? p : null;
}

const indexHtml = () => fs.readFileSync(path.join(__dirname, 'index.html'));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);

  try {
    // الصفحة الرئيسية
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      return res.end(indexHtml());
    }
    if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (url.pathname === '/health') return json(res, 200, { ok: true, rooms: rooms.size });

    // إنشاء غرفة
    if (req.method === 'POST' && url.pathname === '/api/rooms') {
      const body = await readBody(req);
      const room = newRoom();
      const p = addParticipant(room, body.name, true);
      return json(res, 201, { code: room.code, participantId: p.id, secret: p.secret, isHost: true });
    }

    if (parts[0] === 'api' && parts[1] === 'rooms' && parts[2]) {
      const room = rooms.get(parts[2].toUpperCase());
      if (!room) return json(res, 404, { error: 'الغرفة مش موجودة، اتأكد من الكود' });

      // انضمام
      if (req.method === 'POST' && parts[3] === 'join') {
        const body = await readBody(req);
        if (room.participants.size >= MAX_PEOPLE) {
          return json(res, 403, { error: 'الغرفة كاملة (3 أشخاص بالكتير)' });
        }
        const p = addParticipant(room, body.name, false);
        broadcast(room);
        return json(res, 201, { code: room.code, participantId: p.id, secret: p.secret, isHost: false });
      }

      // قناة الأحداث SSE
      if (req.method === 'GET' && parts[3] === 'events') {
        const p = auth(room, url.searchParams.get('pid'), url.searchParams.get('secret'));
        if (!p) return json(res, 401, { error: 'غير مصرح' });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store', Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        p.res = res; p.lastSeen = Date.now();
        sseSend(p, 'state', publicState(room));
        broadcast(room);
        const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 20_000);
        req.on('close', () => {
          clearInterval(ping);
          if (p.res === res) { p.res = null; p.lastSeen = Date.now(); }
          if (rooms.has(room.code)) broadcast(room);
        });
        return;
      }

      // أفعال: تشغيل/مايك/جاهزية/إشارة WebRTC/خروج
      if (req.method === 'POST' && parts[3] === 'action') {
        const body = await readBody(req);
        const p = auth(room, body.pid, body.secret);
        if (!p) return json(res, 401, { error: 'غير مصرح' });
        p.lastSeen = Date.now();

        switch (body.type) {
          case 'playback': {
            room.playback = {
              playing: !!body.playing,
              position: Math.max(0, Number(body.position) || 0),
              rate: Math.min(2, Math.max(0.25, Number(body.rate) || 1)),
              startAt: Number(body.startAt) || 0,
              seq: room.playback.seq + 1, by: p.id,
            };
            broadcast(room);
            break;
          }
          case 'mic':
            p.mic = ['muted', 'open', 'speaking'].includes(body.mic) ? body.mic : 'muted';
            broadcast(room);
            break;
          case 'ready':
            p.ready = !!body.ready;
            p.hasFile = !!body.hasFile;
            if (p.isHost) room.hostFile = body.fileName ? String(body.fileName).slice(0, 120) : room.hostFile;
            broadcast(room);
            break;
          case 'signal': {
            const target = room.participants.get(body.to);
            if (target) sseSend(target, 'signal', { from: p.id, data: body.data });
            break;
          }
          case 'leave':
            removeParticipant(room, p.id);
            break;
          default:
            return json(res, 400, { error: 'فعل غير معروف' });
        }
        return json(res, 200, { ok: true });
      }
    }

    return json(res, 404, { error: 'مش موجود' });
  } catch (e) {
    if (!res.headersSent) json(res, 400, { error: 'طلب غير صالح' });
  }
});

server.listen(PORT, () => console.log(`SyncRoom شغال على http://localhost:${PORT}`));
