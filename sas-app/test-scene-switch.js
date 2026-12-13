#!/usr/bin/env node
/**
 * Direct audio engine test that mimics exact scene switching pattern
 * Tests: mute (switch away) -> wait -> unmute (switch back)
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
  console.log('=== Scene Switch Simulation Test ===\n');
  console.log('Connecting to audio engine on port', PORT);

  const socket = new net.Socket();

  await new Promise((resolve, reject) => {
    socket.connect(PORT, '127.0.0.1', resolve);
    socket.on('error', reject);
  });

  console.log('Connected!\n');

  try {
    // Get track list
    const result = await sendRequest(socket, 'track.list');
    const trackList = Array.isArray(result) ? result : (result.tracks || [result]);

    if (!trackList || trackList.length === 0) {
      console.log('No tracks found. Please create a track first.');
      socket.end();
      return;
    }

    const track = trackList[0];
    console.log(`Using track: ${track.id} (${track.name})`);
    console.log(`Current mute state: ${track.muted}`);
    console.log(`Current volume: ${track.volume}\n`);

    // Ensure playback is running
    console.log('Starting playback...');
    await sendRequest(socket, 'transport.play');
    await sleep(2000);
    console.log('✓ Playing for 2 seconds - you should hear audio\n');

    // === SIMULATE SCENE SWITCH AWAY (to empty scene) ===
    console.log('=== SIMULATING: Switch to empty scene ===');
    console.log('Muting track (like switching to scene with no tracks)...');
    await sendRequest(socket, 'track.setMute', { trackId: track.id, muted: true });
    console.log('✓ Track MUTED - you should hear SILENCE\n');

    await sleep(3000);
    console.log('Stayed on empty scene for 3 seconds...\n');

    // === SIMULATE SCENE SWITCH BACK ===
    console.log('=== SIMULATING: Switch back to original scene ===');
    console.log('Unmuting track...');
    await sendRequest(socket, 'track.setMute', { trackId: track.id, muted: false });
    console.log('✓ Track UNMUTED - you should hear audio again\n');

    console.log('>>> LISTEN NOW: Is there distortion? <<<\n');
    await sleep(5000);

    // === REPEAT THE CYCLE ===
    console.log('=== SECOND CYCLE ===');

    console.log('Muting...');
    await sendRequest(socket, 'track.setMute', { trackId: track.id, muted: true });
    await sleep(2000);

    console.log('Unmuting...');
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
    console.log('If no distortion, the problem is in the TypeScript/UI layer.');

  } catch (err) {
    console.error('Error:', err.message);
  }

  socket.end();
}

runTest().catch(console.error);
