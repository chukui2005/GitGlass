const fs = require('node:fs')
const path = require('node:path')

const main = fs.readFileSync(path.join(__dirname, '..', '..', 'electron', 'main.cjs'), 'utf8')
const appearance = fs.readFileSync(path.join(__dirname, '..', '..', 'electron', 'appearance-service.cjs'), 'utf8')
const opener = fs.readFileSync(path.join(__dirname, '..', '..', 'electron', 'repository-opener.cjs'), 'utf8')

describe('Electron launch configuration', () => {
  it('removes the default application menu on Windows only', () => {
    // Unrelated Electron imports can change without affecting the native menu.
    expect(main).toMatch(/const\s*\{[^}]*\bMenu\b[^}]*\}\s*=\s*require\(['"]electron['"]\)/)
    expect(main.match(/\bMenu\.setApplicationMenu\(/g)).toHaveLength(1)
    expect(main).toContain("if (process.platform === 'win32') Menu.setApplicationMenu(null)")
  })

  it('uses a theme-aware Windows Window Controls Overlay with a 48px custom title bar', () => {
    // The overlay strip starts from the saved effective theme and is recolored
    // by the same appearance service on every system-theme update.
    expect(main).toContain('titleBarOverlay: titleBarOverlay(launchTheme)')
    expect(main).toContain('applyWindowAppearance(mainWindow, launchTheme)')
    expect(appearance).toContain("overlay: '#FFFFFF'")
    expect(appearance).toContain("overlay: '#1B2129'")
    expect(appearance).toContain('height: 48')
  })

  it('keeps the native traffic lights on macOS and never goes frameless', () => {
    expect(main).toContain("titleBarStyle: 'hiddenInset'")
    // Native minimize/maximize/close stay owned by the system (Snap Layouts included).
    expect(main).not.toContain('frame: false')
  })

  it('keeps the minimum window size and brands the window with the platform icon', () => {
    expect(main).toMatch(/minWidth:\s*1024/)
    expect(main).toMatch(/minHeight:\s*680/)
    expect(main).toContain("const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon-256.png'")
  })

  it('classifies repository location as a read-only system record', () => {
    // Moved into its own module so both the folder dialog and the recent-repository
    // switcher validate a path through the same `rev-parse` record.
    expect(opener).toContain("argv: ['rev-parse', '--show-toplevel'], intent: 'Resolve repository root', source: 'background'")
  })

  it('routes the system editor through Electron shell.openPath, not a spawned opener', () => {
    expect(main).toContain('openPath: (filePath) => shell.openPath(filePath)')
  })
})
