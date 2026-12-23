// Electron grants every permission a page asks for unless told otherwise. The microphone is narrowed to what the
// voice note needs: sound only, from the app's own page in its own window. Other permissions are left as they were.

function isAppPage(pageUrl, appUrl) {
  try {
    const page = new URL(pageUrl)
    const app = new URL(appUrl)
    return page.protocol === 'file:' || app.protocol === 'file:'
      ? page.protocol === app.protocol && page.pathname === app.pathname
      : page.origin === app.origin
  } catch {
    return false
  }
}

/** `mediaTypes` is what is being asked for: ['audio'], ['video'], both, or nothing known. */
function allowPermission({ permission, mediaTypes, isMainFrame, pageUrl, appUrl }) {
  if (permission !== 'media') return true
  return isMainFrame !== false
    && Array.isArray(mediaTypes) && mediaTypes.length > 0 && mediaTypes.every((type) => type === 'audio')
    && isAppPage(pageUrl, appUrl)
}

function guardPermissions(session, window, appUrl) {
  const decide = (contents, permission, mediaTypes, isMainFrame) =>
    allowPermission({
      permission,
      mediaTypes,
      isMainFrame,
      // A request from anything but the app's window has no page that counts.
      pageUrl: contents && contents === window.webContents ? contents.getURL() : '',
      appUrl,
    })
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(decide(contents, permission, details.mediaTypes, details.isMainFrame))
  })
  session.setPermissionCheckHandler((contents, permission, _origin, details) =>
    decide(contents, permission, [details.mediaType], details.isMainFrame))
}

module.exports = { allowPermission, guardPermissions }
