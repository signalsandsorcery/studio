#!/usr/bin/env node
/**
 * Direct audio engine test for mute/unmute cycle
 * Tests scene switching behavior without going through full app
 */

const net = require('net');

const PORT = 9998;
let requestId = 1;

function sendRequest(socket, method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = requestId++;
    const request = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

    const handler = (data) => {
      const lines = data.toString().split('\n').filter(l => l.trim());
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
    console.log('Tracks:', JSON.stringify(result, null, 2));

    // Handle both array and object responses
    const trackList = Array.isArray(result) ? result : (result.tracks || result);
    if (!trackList || trackList.length === 0) {
      console.log('\nNo tracks found. Please create a track in the app first.');
      socket.end();
      return;
    }

    const trackId = trackList[0].id;
    console.log(`\nUsing track: ${trackId} (${trackList[0].name})`);

    // Start playback
    console.log('\n=== Starting playback ===');
    await sendRequest(socket, 'transport.play');
    console.log('Playback started');

    await sleep(2000);
    console.log('Playing for 2 seconds...');

    // Mute the track (simulate scene switch away)
    console.log('\n=== MUTING track (scene switch away) ===');
    const muteResult = await sendRequest(socket, 'track.setMute', { trackId, muted: true });
    console.log('Mute result:', muteResult);

    await sleep(3000);
    console.log('Muted for 3 seconds...');

    // Unmute the track (simulate scene switch back)
    console.log('\n=== UNMUTING track (scene switch back) ===');
    const unmuteResult = await sendRequest(socket, 'track.setMute', { trackId, muted: false });
    console.log('Unmute result:', unmuteResult);

    console.log('\n=== Listen for distortion now! ===');
    await sleep(5000);

    // Repeat cycle
    console.log('\n=== Second mute/unmute cycle ===');
    await sendRequest(socket, 'track.setMute', { trackId, muted: true });
    console.log('Muted');
    await sleep(2000);

    await sendRequest(socket, 'track.setMute', { trackId, muted: false });
    console.log('Unmuted - listen for distortion!');
    await sleep(5000);

    console.log('\n=== Test complete ===');

  } catch (err) {
    console.error('Error:', err.message);
  }

  socket.end();
}

runTest().catch(console.error);
