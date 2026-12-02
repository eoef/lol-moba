const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

const PORT = process.env.PORT || 3000;

// public 폴더와 루트 폴더 모두 지원
const publicDir = path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}
app.use(express.static(__dirname));

// 클라이언트가 전용 실시간 서버 연결 여부를 자동 감지하는 엔드포인트
app.get('/api/health', (req, res) => {
  res.json({ ok: true, server: 'lol-moba-socketio', rooms: Object.keys(rooms).length });
});

app.get('/', (req, res) => {
  const publicIndex = path.join(publicDir, 'index.html');
  const rootIndex = path.join(__dirname, 'index.html');
  if (fs.existsSync(publicIndex)) return res.sendFile(publicIndex);
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  res.status(404).send('index.html 파일을 찾을 수 없습니다.');
});

// =========================================================================
// 실시간 멀티플레이 방 관리 및 커스텀 규칙 / 전투 패킷 중계
// =========================================================================
const DEFAULT_SETTINGS = {
  mapId: 'rift',      // 'rift' | 'aram' | 'arena'
  noTurrets: false,   // 포탑 제거 모드
  hpMult: 1.0,        // 체력 배율 (0.5 ~ 3.0)
  dmgMult: 1.0,       // 데미지 배율 (0.5 ~ 2.0)
  spdMult: 1.0,       // 이동속도 배율 (0.7 ~ 1.6)
  cdMult: 1.0,        // 쿨타임 배율 (1.0 표준 / 0.5 빠름 / 0.25 우르프)
  startGold: 800      // 시작 골드 (500 ~ 15000)
};

const rooms = {};

function normalizeSettings(raw = {}) {
  const validMaps = ['rift', 'aram', 'arena'];
  return {
    mapId: validMaps.includes(raw.mapId) ? raw.mapId : 'rift',
    noTurrets: !!raw.noTurrets,
    hpMult: Math.min(3.0, Math.max(0.5, Number(raw.hpMult) || 1.0)),
    dmgMult: Math.min(2.5, Math.max(0.5, Number(raw.dmgMult) || 1.0)),
    spdMult: Math.min(1.8, Math.max(0.6, Number(raw.spdMult) || 1.0)),
    cdMult: Math.min(1.5, Math.max(0.2, Number(raw.cdMult) || 1.0)),
    startGold: Math.min(20000, Math.max(500, Number(raw.startGold) || 800))
  };
}

function sanitizeRoomForClient(room) {
  const cleanSettings = normalizeSettings(room.settings || DEFAULT_SETTINGS);
  return {
    code: room.code,
    hostId: room.hostId,
    started: !!room.started,
    noTurrets: !!cleanSettings.noTurrets,
    settings: cleanSettings,
    members: room.members || {}
  };
}

function removeUserFromRoom(socket, code, userId) {
  const room = rooms[code];
  if (!room || !room.members[userId]) return;

  const leavingName = room.members[userId].name;
  delete room.members[userId];
  socket.leave(code);

  const remainingHumans = Object.values(room.members).filter((m) => !m.isBot);
  if (remainingHumans.length === 0) {
    delete rooms[code];
    return;
  }

  if (room.hostId === userId) {
    room.hostId = remainingHumans[0].id;
  }

  io.to(code).emit('roomUpdate', sanitizeRoomForClient(room));
  io.to(code).emit('systemNotice', { message: `🚪 ${leavingName}님이 대기실을 나갔습니다.` });
}

io.on('connection', (socket) => {
  let joinedCode = null;
  let joinedUserId = null;

  // 1. 새 온라인 방 생성
  socket.on('createRoom', ({ code, userId, member, settings }, ack) => {
    const cleanCode = String(code || '').trim().toUpperCase();
    if (!cleanCode || !userId || !member) {
      if (typeof ack === 'function') ack({ ok: false, error: '잘못된 방 생성 요청입니다.' });
      return;
    }

    if (joinedCode && joinedUserId) {
      removeUserFromRoom(socket, joinedCode, joinedUserId);
    }

    rooms[cleanCode] = {
      code: cleanCode,
      hostId: userId,
      started: false,
      settings: normalizeSettings(settings || DEFAULT_SETTINGS),
      members: {
        [userId]: { ...member, id: userId, team: 'blue', isBot: false }
      }
    };

    joinedCode = cleanCode;
    joinedUserId = userId;
    socket.join(cleanCode);

    const payload = sanitizeRoomForClient(rooms[cleanCode]);
    io.to(cleanCode).emit('roomUpdate', payload);
    if (typeof ack === 'function') ack({ ok: true, room: payload });
  });

  // 2. 초대 코드로 방 참가
  socket.on('joinRoom', ({ code, userId, member }, ack) => {
    const cleanCode = String(code || '').trim().toUpperCase();
    const room = rooms[cleanCode];
    if (!room) {
      if (typeof ack === 'function') {
        ack({ ok: false, error: `방 [${cleanCode}]을 찾을 수 없습니다. 코드를 다시 확인해 주세요.` });
      }
      return;
    }

    if (room.started) {
      if (typeof ack === 'function') {
        ack({ ok: false, error: `방 [${cleanCode}]은 이미 게임이 진행 중입니다.` });
      }
      return;
    }

    if (joinedCode && joinedUserId && joinedCode !== cleanCode) {
      removeUserFromRoom(socket, joinedCode, joinedUserId);
    }

    const allMembers = Object.values(room.members);
    const blueCount = allMembers.filter((m) => m.team === 'blue').length;
    const redCount = allMembers.filter((m) => m.team === 'red').length;
    const autoTeam = blueCount <= redCount ? 'blue' : 'red';

    room.members[userId] = {
      ...member,
      id: userId,
      team: room.members[userId]?.team || autoTeam,
      isBot: false
    };

    joinedCode = cleanCode;
    joinedUserId = userId;
    socket.join(cleanCode);

    const payload = sanitizeRoomForClient(room);
    io.to(cleanCode).emit('roomUpdate', payload);
    io.to(cleanCode).emit('memberJoined', { name: member.name || '소환사' });
    if (typeof ack === 'function') ack({ ok: true, room: payload });
  });

  // 3. 챔피언 / 룬 / 스펠 / 팀 / 준비 상태 변경
  socket.on('updateMember', ({ code, userId, member }) => {
    const room = rooms[code];
    if (!room || !room.members[userId] || !member) return;
    room.members[userId] = { ...room.members[userId], ...member, id: userId };
    io.to(code).emit('roomUpdate', sanitizeRoomForClient(room));
  });

  // 4. AI 봇 추가
  socket.on('addBot', ({ code, bot }) => {
    const room = rooms[code];
    if (!room || !bot || !bot.id) return;
    room.members[bot.id] = { ...bot, isBot: true, ready: true };
    io.to(code).emit('roomUpdate', sanitizeRoomForClient(room));
  });

  // 5. 커스텀 방 상세 규칙 변경 (맵·포탑·HP·데미지·속도·쿨타임·시작골드 - 방장 전용)
  socket.on('updateRoomSettings', ({ code, userId, settings, noTurrets }) => {
    const room = rooms[code];
    if (!room || room.hostId !== userId) return;
    const merged = {
      ...room.settings,
      ...(settings || {}),
      ...(typeof noTurrets === 'boolean' ? { noTurrets } : {})
    };
    room.settings = normalizeSettings(merged);
    io.to(code).emit('roomUpdate', sanitizeRoomForClient(room));
  });

  // 6. AI 봇 및 플레이어 추방 (방장 전용)
  socket.on('kickMember', ({ code, userId, targetId }) => {
    const room = rooms[code];
    if (!room || room.hostId !== userId || !targetId || targetId === userId) return;
    const target = room.members[targetId];
    if (!target) return;

    const kickedName = target.name || '참가자';
    delete room.members[targetId];
    io.to(code).emit('kickedMember', { targetId, name: kickedName });
    io.to(code).emit('roomUpdate', sanitizeRoomForClient(room));
    io.to(code).emit('systemNotice', { message: `🚫 ${kickedName}님이 방장에 의해 추방되었습니다.` });
  });

  // 7. 매치 시작 (방장 전용)
  socket.on('startMatch', ({ code, userId }) => {
    const room = rooms[code];
    if (!room || room.hostId !== userId) return;
    room.started = true;
    const roster = Object.values(room.members);
    io.to(code).emit('roomUpdate', sanitizeRoomForClient(room));
    io.to(code).emit('startMatch', {
      roster,
      noTurrets: !!room.settings.noTurrets,
      settings: room.settings
    });
  });

  // 8. 방 나가기
  socket.on('leaveRoom', ({ code, userId }) => {
    removeUserFromRoom(socket, code, userId);
    if (joinedCode === code) {
      joinedCode = null;
      joinedUserId = null;
    }
  });

  // 9. 인게임 실시간 패킷 중계
  socket.on('gamePacket', ({ code, packet }) => {
    if (!code || !packet) return;
    socket.to(code).emit('gamePacket', packet);
  });

  // 10. 연결 종료 처리
  socket.on('disconnect', () => {
    if (joinedCode && joinedUserId) {
      removeUserFromRoom(socket, joinedCode, joinedUserId);
    }
  });
});

server.listen(PORT, () => {
  console.log(`⚔️ 소환사의 협곡 멀티플레이 서버가 포트 ${PORT}에서 실행 중입니다!`);
});
