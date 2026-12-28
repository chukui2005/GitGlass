// @vitest-environment jsdom
import { createElement as h } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nProvider } from '../../src/i18n.js'
import { ImageComparison, isImagePath } from '../../src/image-comparison.jsx'
import '../support/english-catalog.mjs'

const before = { src: 'data:image/png;base64,AA==', width: 2, height: 1, size: 1048 }
const after = { ...before, src: 'data:image/png;base64,Ag==' }
const request = { area: 'unstaged', path: 'src/图[1].PNG' }
const pair = { ok: true, before, after }

function mount(api, request, onClose = vi.fn(), language = 'zh-CN') {
  return h(I18nProvider, { language }, h(ImageComparison, { api, request, onClose }))
}
async function ready(alt, width = 2, height = 1) {
  const image = await screen.findByAltText(alt)
  Object.defineProperties(image, { naturalWidth: { value: width }, naturalHeight: { value: height } })
  fireEvent.load(image)
}
afterEach(() => { vi.restoreAllMocks() })

it('moves the divider by keyboard and highlights only changed pixels at native resolution', async () => {
  const user = userEvent.setup()
  const api = { getImageComparison: vi.fn().mockResolvedValue(pair) }
  const close = vi.fn()
  const pixels = [0, 0, 0, 255, 20, 30, 40, 255]
  const draw = {
    clearRect: vi.fn(), drawImage: vi.fn(), putImageData: vi.fn(),
    getImageData: vi.fn().mockReturnValueOnce({ data: new Uint8ClampedArray(pixels) })
      .mockReturnValueOnce({ data: new Uint8ClampedArray([0, 0, 0, 255, 20, 30, 40, 254]) }),
  }
  vi.spyOn(window.HTMLCanvasElement.prototype, 'getContext').mockReturnValue(draw)
  render(mount(api, request, close))
  await ready('暂存区')
  await ready('工作区')
  const slider = screen.getByRole('slider', { name: '图片分界位置' })
  expect(slider).toHaveFocus()
  await user.keyboard('{ArrowLeft}')
  expect(slider).toHaveValue('49')
  await user.keyboard('{Shift>}{ArrowRight}{/Shift}')
  expect(slider).toHaveValue('59')
  fireEvent.change(slider, { target: { value: '49' } })
  expect(draw.drawImage).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '高亮变化' }))
  expect(screen.getByText('已高亮 1 个变化像素')).toBeVisible()
  expect(screen.queryByRole('slider')).toBeNull()
  expect(draw.getImageData).toHaveBeenCalledWith(0, 0, 2, 1)
  expect(Array.from(draw.putImageData.mock.calls[0][0].data)).toEqual([0, 0, 0, 66, 236, 45, 113, 255])
  await user.click(screen.getByRole('button', { name: '滑动对照' }))
  expect(screen.getByRole('slider')).toHaveValue('49')
  await user.keyboard('{Escape}')
  expect(close).toHaveBeenCalledTimes(1)
  expect(api.getImageComparison).toHaveBeenCalledOnce()
})

it('shows one-sided additions and deletions and ignores stale requests', async () => {
  let respond
  const api = { getImageComparison: vi.fn().mockReturnValueOnce(new Promise(resolve => { respond = resolve }))
    .mockResolvedValueOnce({ ...pair, before: null }).mockResolvedValueOnce({ ...pair, after: null }) }
  const view = render(mount(api, request))
  view.rerender(mount(api, { ...request, area: 'commit', sha: 'a'.repeat(40) }, undefined, 'en-US'))
  await ready('Selected commit')
  expect(screen.getByText('No image in this version')).toBeVisible()
  await act(async () => respond(pair))
  expect(screen.queryByAltText('First parent')).toBeNull()
  expect(screen.queryByRole('slider')).toBeNull()
  view.rerender(mount(api, { ...request, area: 'staged' }))
  await ready('当前提交')
  expect(screen.getByText('此版本无图片')).toBeVisible()
  expect(screen.queryByAltText('暂存区')).toBeNull()
})

it('reports invalid, oversized, and undecodable images without offering a dead slider', async () => {
  const api = { getImageComparison: vi.fn().mockResolvedValueOnce(pair)
    .mockResolvedValueOnce({ ok: false, reason: '图片过大。单张不超过 4 MiB，画布不超过 838 万像素。' })
    .mockRejectedValueOnce(new Error('private path')) }
  const view = render(mount(api, request))
  fireEvent.error(await screen.findByAltText('暂存区'))
  expect(screen.getByRole('alert')).toHaveTextContent('无法显示这张图片')
  expect(screen.queryByRole('slider')).toBeNull()
  view.rerender(mount(api, { ...request, path: 'large.jpg' }, undefined, 'en-US'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Image too large')
  view.rerender(mount(api, { ...request, path: 'missing.jpg' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('无法安全读取图片')
  expect(isImagePath('a.JPEG')).toBe(true)
  expect(isImagePath('screenshot.png.exe')).toBe(false)
})
