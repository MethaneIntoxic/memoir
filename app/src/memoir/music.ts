import type { MemoirMusicTrack, MusicProvider } from './types.ts'

export const MAX_AUDIO_FILE_BYTES = 6 * 1024 * 1024

export type ParsedMusicLink = {
  provider: MusicProvider
  label: string
  url: string
  embedUrl: string | null
}

function cleanTrackFileName(name: string): string {
  return name
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
}

export function detectMusicLink(raw: string): ParsedMusicLink | null {
  const trimmed = raw.trim()
  if (!/^https?:\/\//i.test(trimmed)) {
    return null
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null
  }

  const host = parsed.hostname.toLowerCase()
  const path = parsed.pathname

  if (host.includes('spotify.com')) {
    const match = path.match(/\/(track|album|playlist)\/([A-Za-z0-9]+)/)
    const embedUrl = match ? `https://open.spotify.com/embed/${match[1]}/${match[2]}?utm_source=generator` : null
    return {
      provider: 'spotify',
      label: 'Spotify track',
      url: parsed.toString(),
      embedUrl,
    }
  }

  if (host.includes('music.apple.com')) {
    const embedUrl = parsed.toString().replace('https://music.apple.com/', 'https://embed.music.apple.com/')
    return {
      provider: 'apple',
      label: 'Apple Music',
      url: parsed.toString(),
      embedUrl: embedUrl.startsWith('https://embed.music.apple.com/') ? embedUrl : null,
    }
  }

  if (host.includes('youtube.com') || host === 'youtu.be') {
    const videoId = host === 'youtu.be'
      ? path.replace(/^\/+/, '').split('/')[0] || ''
      : parsed.searchParams.get('v') || ''
    return {
      provider: 'youtube',
      label: 'YouTube Music',
      url: parsed.toString(),
      embedUrl: videoId ? `https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}` : null,
    }
  }

  if (host.includes('soundcloud.com')) {
    return {
      provider: 'soundcloud',
      label: 'SoundCloud',
      url: parsed.toString(),
      embedUrl: null,
    }
  }

  return {
    provider: 'web',
    label: parsed.hostname.replace(/^www\./, ''),
    url: parsed.toString(),
    embedUrl: null,
  }
}

export function buildMusicTrackFromInput(raw: string): MemoirMusicTrack | null {
  const link = detectMusicLink(raw)
  if (!link) return null
  return {
    kind: 'link',
    name: link.label,
    url: link.url,
    provider: link.provider,
  }
}

export function buildMusicSearchUrl(provider: 'spotify' | 'youtube', query: string): string {
  const cleaned = query.trim()
  if (provider === 'spotify') {
    return `https://open.spotify.com/search/${encodeURIComponent(cleaned)}`
  }
  return `https://music.youtube.com/search?q=${encodeURIComponent(cleaned)}`
}

export async function readAudioFileAsTrack(file: File): Promise<MemoirMusicTrack> {
  if (!file.type.startsWith('audio/') && !/\.(mp3|m4a|wav|ogg|aac|flac|webm)$/i.test(file.name)) {
    throw new Error('Please choose an audio file (.mp3, .m4a, .wav, or .ogg).')
  }
  if (file.size > MAX_AUDIO_FILE_BYTES) {
    throw new Error('Audio clip is too large. Keep tracks under 6 MB so they stay fast and exportable.')
  }

  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result.startsWith('data:audio/')) {
        resolve(reader.result)
      } else if (typeof reader.result === 'string') {
        // Normalize octet-stream fallback when OS omits audio mime
        const base64Part = reader.result.split(',')[1] || ''
        resolve(`data:audio/mpeg;base64,${base64Part}`)
      } else {
        reject(new Error('Could not read that audio file.'))
      }
    }
    reader.onerror = () => reject(new Error('Could not read that audio file.'))
    reader.readAsDataURL(file)
  })

  return {
    kind: 'audio',
    name: cleanTrackFileName(file.name) || 'Attached track',
    dataUrl,
  }
}
