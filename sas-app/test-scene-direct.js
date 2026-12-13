#!/usr/bin/env node
/**
 * Direct audio engine test for scene switching
 * Project l777: scene "0bf7be" (with track) and "2b7c33" (empty)
 */

const net = require('net');

const PORT = 9998;
let requestId = 1;

function sendRequest(socket, method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = requestId++;
    const request = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

    let buffer = '';
    const handler = (data) => {
      buffer += data.toString();
      const lines = buffer.split('\n').filter(l => l.trim());
      for (const line of lines) {
        try {
          const response = JSON.parse(line);
          if (response.id === id) {
            socket.removeListener('data', handler);
            if (response.error) {
              reject(new Error(response.error.message));
            } else {
              resolve(response.result);
            }
            return;
          }
        } catch (e) {}
      }
    };

    socket.on('data', handler);
    socket.write(request);

    setTimeout(() => {
      socket.removeListener('data', handler);
      reject(new Error('Timeout'));
    }, 5000);
  });
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function runTest() {
  console.log('=== Direct Scene Switch Test ===\n');
  console.log('Project: l777');
  console.log('Scene with track: 0bf7be');
  console.log('Empty scene: 2b7c33\n');

  console.log('Connecting to audio engine on port', PORT);

  const socket = new net.Socket();

  await new Promise((resolve, reject) => {
    socket.connect(PORT, '127.0.0.1', resolve);
    socket.on('error', reject);
  });

  console.log('Connected!\n');

  try {
    // Get track list
    console.log('=== Getting track list ===');
    const result = await sendRequest(socket, 'track.list');
    const trackList = Array.isArray(result) ? result : (result.tracks || [result]);

    console.log('Tracks found:', trackList.length);
    for (const t of trackList) {
      console.log(`  - ${t.id}: ${t.name} (muted: ${t.muted})`);
    }

    if (!trackList || trackList.length === 0) {
      console.log('\nNo tracks found. Please ensure the track is loaded to the engine.');
      socket.end();
      return;
    }

    const track = trackList[0];
    console.log(`\nUsing track: ${track.id} (${track.name})`);

    // Ensure playback is running
    console.log('\n=== Starting playback ===');
    await sendRequest(socket, 'transport.play');
    await sleep(3000);
    console.log('Playing for 3 seconds - you should hear audio\n');

    // === SIMULATE SCENE SWITCH TO EMPTY SCENE (2b7c33) ===
    console.log('=== SIMULATING: Switch to empty scene 2b7c33 ===');
    console.log('Muting track (like switching to scene with no tracks)...');
    const muteResult = await sendRequest(socket, 'track.setMute', { trackId: track.id, muted: true });
    console.log('Mute result:', muteResult);
    console.log('Track MUTED - you should hear SILENCE\n');

    await sleep(3000);
    console.log('Stayed on empty scene for 3 seconds...\n');

    // === SIMULATE SCENE SWITCH BACK TO 0bf7be ===
    console.log('=== SIMULATING: Switch back to scene 0bf7be ===');
    console.log('Unmuting track...');
    const unmuteResult = await sendRequest(socket, 'track.setMute', { trackId: track.id, muted: false });
    console.log('Unmute result:', unmuteResult);
    console.log('Track UNMUTED - you should hear audio again\n');

    console.log('>>> LISTEN NOW: Is there distortion at bar 1? <<<\n');
    await sleep(5000);

    // === SECOND CYCLE ===
    console.log('=== SECOND CYCLE ===');
    console.log('Muting (switch to empty scene)...');
    await sendRequest(socket, 'track.setMute', { trackId: track.id, muted: true });
    await sleep(2000);

    console.log('Unmuting (switch back)...');
    await sendRequest(socket, 'track.setMute', { trackId: track.id, muted: false });
    console.log('>>> LISTEN: Any distortion on second unmute? <<<\n');
    await sleep(5000);

    // === THIRD CYCLE ===
    console.log('=== THIRD CYCLE ===');
    console.log('Muting...');
    await sendRequest(socket, 'track.setMute', { trackId: track.id, muted: true });
    await sleep(2000);

    console.log('Unmuting...');
    await sendRequest(socket, 'track.setMute', { trackId: track.id, muted: false });
    console.log('>>> LISTEN: Any distortion on third unmute? <<<\n');
    await sleep(5000);

    console.log('=== Test complete ===');
    console.log('If you heard distortion during any unmute, the problem is in the audio engine.');
    console.log('If no distortion, the problem is elsewhere (TypeScript/UI layer).');

  } catch (err) {
    console.error('Error:', err.message);
  }

  socket.end();
}

runTest().catch(console.error);
