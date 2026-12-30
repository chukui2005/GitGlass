// @vitest-environment jsdom
//
// 中央空态必须区分首启、干净仓库、已有改动但未选文件三种状态（P1）。
import { createElement } from 'react'
import { render } from '@testing-library/react'
import { WorkspaceEmptyState } from '../../src/workbench-ui.jsx'

describe('WorkspaceEmptyState (rendered)', () => {
  it('shows the first-run guidance when no repository is open', () => {
    const { container } = render(createElement(WorkspaceEmptyState, { hasRepo: false, hasChanges: false }))
    const empty = container.querySelector('.workspace-empty')
    expect(empty).toHaveTextContent('还没有打开仓库')
    expect(empty).toHaveTextContent('从左侧或顶栏打开本地 Git 仓库开始使用')
    expect(empty).not.toHaveTextContent('工作区没有未提交的改动')
  })

  it('points a clean repository to History review', () => {
    const { container } = render(createElement(WorkspaceEmptyState, { hasRepo: true, hasChanges: false }))
    const empty = container.querySelector('.workspace-empty')
    expect(empty).toHaveTextContent('工作区没有未提交的改动')
    expect(empty.querySelector('button')).toHaveTextContent('查看提交历史')
    expect(empty).not.toHaveTextContent('从左侧文件列表选择文件查看差异')
  })

  it('points a dirty repository with no selected file to the file list', () => {
    const { container } = render(createElement(WorkspaceEmptyState, { hasRepo: true, hasChanges: true }))
    const empty = container.querySelector('.workspace-empty')
    expect(empty).toHaveTextContent('未选择要查看的文件')
    expect(empty).toHaveTextContent('从左侧文件列表选择文件查看差异')
    expect(empty).not.toHaveTextContent('工作区没有未提交的改动')
  })
})
