import {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  entersState,
  getVoiceConnection,
  NoSubscriberBehavior,
} from "@discordjs/voice";
import play from "play-dl";

// Per-guild state: guildId → { songs, player, connection, currentSong, textChannel }
const queues = new Map();

function getOrCreate(guildId) {
  if (!queues.has(guildId)) {
    queues.set(guildId, { songs: [], player: null, connection: null, currentSong: null, textChannel: null });
  }
  return queues.get(guildId);
}

export function getGuildQueue(guildId)   { return queues.get(guildId) ?? null; }
export function deleteGuildQueue(guildId) { queues.delete(guildId); }
export function getNowPlaying(guildId)   { return queues.get(guildId)?.currentSong ?? null; }
export function getQueueSongs(guildId)   { return queues.get(guildId)?.songs ?? []; }

export function formatDuration(secs) {
  if (!secs) return "Live";
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return [h || null, h ? String(m).padStart(2, "0") : m, String(s).padStart(2, "0")]
    .filter(x => x !== null).join(":");
}

function nowPlayingEmbed(song) {
  return {
    color: 0x1db954,
    title: "🎵 Now Playing",
    description: `**[${song.title}](${song.url})**`,
    fields: [
      { name: "Duration",     value: formatDuration(song.duration), inline: true },
      { name: "Requested by", value: song.requestedBy ?? "Unknown",  inline: true },
    ],
    ...(song.thumbnail ? { thumbnail: { url: song.thumbnail } } : {}),
  };
}

async function playNext(guildId) {
  const q = queues.get(guildId);
  if (!q) return;

  if (!q.songs.length) {
    q.currentSong = null;
    return;
  }

  const song = q.songs.shift();
  q.currentSong = song;

  try {
    const streamed = await play.stream(song.url, { quality: 2 });
    const resource = createAudioResource(streamed.stream, { inputType: streamed.type });
    q.player.play(resource);
    q.textChannel?.send({ embeds: [nowPlayingEmbed(song)] }).catch(() => {});
  } catch (err) {
    console.error("Stream error:", err.message);
    q.textChannel?.send(`❌ Could not play **${song.title}**, skipping...`).catch(() => {});
    await playNext(guildId);
  }
}

async function joinChannel(voiceChannel, guildId, textChannel) {
  const q = getOrCreate(guildId);
  q.textChannel = textChannel;

  // Reuse existing connection
  const existing = getVoiceConnection(guildId);
  if (existing && q.player) {
    q.connection = existing;
    return;
  }

  const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
  player.on(AudioPlayerStatus.Idle, () => playNext(guildId));
  player.on("error", err => { console.error("Player error:", err.message); playNext(guildId); });
  q.player = player;

  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId,
    adapterCreator: voiceChannel.guild.voiceAdapterCreator,
    selfDeaf: true,
  });
  connection.subscribe(player);
  q.connection = connection;

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5000),
      ]);
    } catch {
      connection.destroy();
      deleteGuildQueue(guildId);
    }
  });
}

export async function addToQueue(guildId, voiceChannel, textChannel, query, requestedBy) {
  await joinChannel(voiceChannel, guildId, textChannel);
  const q = getOrCreate(guildId);

  // Resolve song info
  let song;
  try {
    if (play.yt_validate(query) === "video") {
      const info = await play.video_info(query);
      const d = info.video_details;
      song = { title: d.title ?? "Unknown", url: query, duration: d.durationInSec ?? 0, thumbnail: d.thumbnails?.[0]?.url, requestedBy };
    } else {
      const results = await play.search(query, { limit: 1, source: { youtube: "video" } });
      if (!results.length) return null;
      const v = results[0];
      song = { title: v.title ?? "Unknown", url: v.url, duration: v.durationInSec ?? 0, thumbnail: v.thumbnails?.[0]?.url, requestedBy };
    }
  } catch (err) {
    console.error("Search error:", err.message);
    return null;
  }

  const wasIdle = !q.currentSong;
  q.songs.push(song);
  const position = q.songs.length;

  if (wasIdle) {
    await playNext(guildId);
    return { song, nowPlaying: true };
  }
  return { song, nowPlaying: false, position };
}

export function skipCurrent(guildId) {
  const q = queues.get(guildId);
  if (!q?.player) return false;
  q.player.stop(); // Idle handler calls playNext
  return true;
}

export function pauseMusic(guildId) {
  const q = queues.get(guildId);
  if (!q?.player) return false;
  return q.player.pause();
}

export function resumeMusic(guildId) {
  const q = queues.get(guildId);
  if (!q?.player) return false;
  return q.player.unpause();
}

export function stopMusic(guildId) {
  const q = queues.get(guildId);
  if (!q) return false;
  q.songs = [];
  q.currentSong = null;
  q.player?.stop(true);
  q.connection?.destroy();
  deleteGuildQueue(guildId);
  return true;
}

export function clearQueueSongs(guildId) {
  const q = queues.get(guildId);
  if (!q) return false;
  q.songs = [];
  return true;
}

export function leaveChannel(guildId) {
  const conn = getVoiceConnection(guildId);
  if (conn) { conn.destroy(); deleteGuildQueue(guildId); return true; }
  return false;
}
