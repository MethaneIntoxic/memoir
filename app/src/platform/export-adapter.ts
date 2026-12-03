import { Capacitor, registerPlugin } from '@capacitor/core'

type NativeFilesBridge = {
  shareFile(payload: { name: string; mimeType: string; base64Data: string }): Promise<unknown>
  shareFiles(payload: { files: Array<{ name: string; mimeType: string; base64Data: string }> }): Promise<unknown>
}

export type BinaryShareFile = { name: string; mimeType: string; content: Uint8Array }

const MemoirFiles = registerPlugin<NativeFilesBridge>('MemoirFiles')

function isNativeMobile(): boolean {
  const platform = Capacitor.getPlatform()
  return platform === 'android' || platform === 'ios'
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return btoa(binary)
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const arrayBuffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(arrayBuffer).set(bytes)
  return arrayBuffer
}

export function binaryShareFileToBlob(file: BinaryShareFile): Blob {
  return new Blob([toArrayBuffer(file.content)], { type: file.mimeType })
}

export function binaryShareFileToFile(file: BinaryShareFile): File {
  return new File([toArrayBuffer(file.content)], file.name, { type: file.mimeType })
}

function downloadBlob(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1500)
}

export function canWebShareFiles(items: BinaryShareFile[]): boolean {
  if (typeof navigator === 'undefined' || typeof File === 'undefined') {
    return false
  }
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
    return false
  }
  if (!items.length) {
    return false
  }
  try {
    const files = items.map(binaryShareFileToFile)
    return navigator.canShare({ files })
  } catch {
    return false
  }
}

export async function shareBinaryFilesViaWebShare(
  items: BinaryShareFile[],
  title?: string,
): Promise<'shared' | 'cancelled' | 'unsupported'> {
  if (!canWebShareFiles(items)) {
    return 'unsupported'
  }
  const files = items.map(binaryShareFileToFile)
  try {
    await navigator.share({
      files,
      ...(title ? { title } : {}),
    })
    return 'shared'
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      return 'cancelled'
    }
    throw error
  }
}

export function downloadBinaryFileDirect(item: BinaryShareFile): void {
  downloadBlob(item.name, binaryShareFileToBlob(item))
}

export async function deliverTextFile(name: string, content: string, mimeType: string): Promise<void> {
  await deliverBinaryFile(name, new TextEncoder().encode(content), mimeType)
}

export type FileDelivery = 'download' | 'share-sheet'

export async function deliverBinaryFile(name: string, content: Uint8Array, mimeType: string): Promise<FileDelivery> {
  if (isNativeMobile()) {
    if (!Capacitor.isPluginAvailable('MemoirFiles')) {
      throw new Error('native-export-plugin-unavailable')
    }
    await MemoirFiles.shareFile({ name, mimeType, base64Data: bytesToBase64(content) })
    return 'share-sheet'
  }

  downloadBlob(name, new Blob([toArrayBuffer(content)], { type: mimeType }))
  return 'download'
}

export async function deliverBinaryFiles(files: BinaryShareFile[]): Promise<void> {
  if (!files.length) {
    throw new Error('native-export-empty-file-list')
  }

  if (isNativeMobile()) {
    if (!Capacitor.isPluginAvailable('MemoirFiles')) {
      throw new Error('native-export-plugin-unavailable')
    }
    await MemoirFiles.shareFiles({
      files: files.map((file) => ({
        name: file.name,
        mimeType: file.mimeType,
        base64Data: bytesToBase64(file.content),
      })),
    })
    return
  }

  for (const file of files) {
    downloadBlob(file.name, binaryShareFileToBlob(file))
  }
}

export { isNativeMobile }
