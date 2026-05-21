import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const host = process.env.CAPTURE_HOST || "127.0.0.1";
const port = Number(process.env.CAPTURE_PORT || 7071);
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const captureDir = path.resolve(rootDir, "captures", runId);
const eventsPath = path.join(captureDir, "events.jsonl");
const streams = new Map();
let lastMeetStatusKey = null;

fs.mkdirSync(captureDir, { recursive: true });

function safeName(value) {
  return String(value || "unknown")
    .replace(/[^a-z0-9._-]+/gi, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80) || "unknown";
}

function wavHeader({ dataLength, sampleRate, channels }) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;

  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataLength, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataLength, 40);
  return header;
}

function getStream(message) {
  const id = message.streamId || "unknown-stream";
  let stream = streams.get(id);
  if (stream) return stream;

  const baseName = id === "mixed" ? "mixed_meeting_audio" : `${safeName(message.speaker)}_${safeName(id).slice(0, 24)}`;
  const wavPath = path.join(captureDir, `${baseName}.wav`);
  const metadataPath = path.join(captureDir, `${baseName}.jsonl`);
  const fd = fs.openSync(wavPath, "w");
  fs.writeSync(fd, wavHeader({
    dataLength: 0,
    sampleRate: message.sampleRate || 16000,
    channels: message.channels || 1
  }), 0, 44, 0);

  stream = {
    channels: message.channels || 1,
    dataLength: 0,
    fd,
    id,
    metadataPath,
    sampleRate: message.sampleRate || 16000,
    speaker: message.speaker || "unknown",
    wavPath
  };

  streams.set(id, stream);
  appendMetadata(stream, {
    type: "receiver_stream_created",
    streamId: id,
    speaker: stream.speaker,
    wavPath,
    createdAt: new Date().toISOString()
  });
  console.log(`[receiver] stream ${id} -> ${path.relative(rootDir, wavPath)}`);
  return stream;
}

function appendMetadata(stream, message) {
  const copy = { ...message };
  delete copy.pcm;
  fs.appendFileSync(stream.metadataPath, `${JSON.stringify(copy)}\n`);
}

function appendEvent(message) {
  const copy = { ...message };
  delete copy.pcm;
  fs.appendFileSync(eventsPath, `${JSON.stringify(copy)}\n`);
}

function appendAudio(message) {
  const stream = getStream(message);
  const audio = Buffer.from(message.pcm, "base64");
  fs.writeSync(stream.fd, audio, 0, audio.length, 44 + stream.dataLength);
  stream.dataLength += audio.length;
  fs.writeSync(stream.fd, wavHeader(stream), 0, 44, 0);
  appendMetadata(stream, message);

  if (message.speaker && message.speaker !== stream.speaker) {
    stream.speaker = message.speaker;
    appendMetadata(stream, {
      type: "receiver_speaker_changed",
      streamId: stream.id,
      speaker: stream.speaker,
      changedAt: new Date().toISOString()
    });
  }
}

function isMeetPage(message) {
  try {
    return new URL(message.pageUrl).hostname === "meet.google.com";
  } catch (_) {
    return false;
  }
}

function streamSummary(streamsValue) {
  return (streamsValue || []).map((stream) => ({
    id: stream.streamId,
    speaker: stream.speaker,
    method: stream.speakerMethod,
    rms: stream.lastRms,
    sequence: stream.sequence
  }));
}

const server = new WebSocketServer({ host, port });

server.on("listening", () => {
  console.log(`[receiver] listening on ws://${host}:${port}`);
  console.log(`[receiver] writing captures to ${captureDir}`);
});

server.on("error", (error) => {
  console.error(`[receiver] failed to listen on ${host}:${port}: ${error.message}`);
  process.exitCode = 1;
});

server.on("connection", (socket, request) => {
  console.log(`[receiver] connected from ${request.socket.remoteAddress}`);

  socket.on("message", (data) => {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch (error) {
      console.warn(`[receiver] invalid JSON: ${error.message}`);
      return;
    }

    appendEvent(message);

    if (message.type === "audio_chunk" && message.pcm) {
      appendAudio(message);
      return;
    }

    if (message.type === "speaker_event") {
      console.log("[receiver] speaker_event", {
        eventType: message.eventType,
        speaker: message.speaker,
        method: message.method,
        relativeTimestampMs: message.relativeTimestampMs
      });
      return;
    }

    if (message.streamId && streams.has(message.streamId)) {
      appendMetadata(streams.get(message.streamId), message);
    }

    if (message.type === "capture_status" && isMeetPage(message)) {
      const names = message.participants?.map((participant) => participant.name).slice(0, 10) || [];
      const key = JSON.stringify({
        state: message.meetingState,
        names,
        activeSpeakers: message.activeSpeakers,
        streams: streamSummary(message.streams)
      });
      if (key !== lastMeetStatusKey) {
        lastMeetStatusKey = key;
        console.log("[receiver] meet_status", {
          state: message.meetingState,
          names,
          activeSpeakers: message.activeSpeakers,
          streams: streamSummary(message.streams)
        });
      }
      return;
    }

    if (message.type !== "capture_status") {
      if (message.type === "participant_snapshot") {
        if (!isMeetPage(message)) return;
        const names = message.participants?.map((participant) => participant.name).slice(0, 10) || [];
        if (names.length === 0 && message.activeSpeakers?.length === 0) return;
        console.log("[receiver] participants", {
          state: message.meetingState,
          names,
          activeSpeakers: message.activeSpeakers
        });
      } else {
        console.log(`[receiver] ${message.type}`, {
          streamId: message.streamId,
          speaker: message.speaker,
          method: message.method,
          activeStreams: message.activeStreams
        });
      }
    }
  });
});

function close() {
  for (const stream of streams.values()) {
    fs.writeSync(stream.fd, wavHeader(stream), 0, 44, 0);
    fs.closeSync(stream.fd);

    const finalBaseName = `${safeName(stream.speaker)}_${safeName(stream.id).slice(0, 24)}`;
    const finalWavPath = path.join(captureDir, `${finalBaseName}.wav`);
    const finalMetadataPath = path.join(captureDir, `${finalBaseName}.jsonl`);
    try {
      if (finalWavPath !== stream.wavPath && !fs.existsSync(finalWavPath)) {
        fs.renameSync(stream.wavPath, finalWavPath);
      }
      if (finalMetadataPath !== stream.metadataPath && !fs.existsSync(finalMetadataPath)) {
        fs.renameSync(stream.metadataPath, finalMetadataPath);
      }
    } catch (error) {
      console.warn(`[receiver] could not rename final files for ${stream.id}: ${error.message}`);
    }
  }
  server.close();
  console.log(`[receiver] captures saved in ${captureDir}`);
}

process.once("SIGINT", () => {
  close();
  process.exit(0);
});

process.once("SIGTERM", () => {
  close();
  process.exit(0);
});
