import { useState } from 'react';
import {
  FolderGit2,
  FolderOpen,
  GitBranch,
  Pencil,
  Plus,
  Save,
  Trash2,
  Users,
} from 'lucide-react';
import type {
  BackupManifest,
  ConfigurationSnapshot,
  ProjectView,
  SupervisorState,
} from '../types/desktop';
import { ChipToggle, CopyButton, IconButton, Modal } from '../components/Controls';

interface ProjectsPageProps {
  config: ConfigurationSnapshot;
  onConfigUpdated: (next: {
    config: ConfigurationSnapshot;
    backups: BackupManifest[];
    runtimeState: SupervisorState;
  }) => void;
}

export function ProjectsPage({ config, onConfigUpdated }: ProjectsPageProps) {
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'warn' | 'danger'; text: string } | null>(null);
  const [modalError, setModalError] = useState('');
  const [saving, setSaving] = useState(false);

  const [editingProject, setEditingProject] = useState<{
    isNew: boolean;
    key: string;
    name: string;
    baseBranch: string;
    testBranches: string[];
    availableBranches: string[];
    repos: Array<{ role: string; path: string }>;
  } | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<ProjectView | null>(null);
  const [showAllTestBranches, setShowAllTestBranches] = useState(false);

  const linkedGroupsFor = (projectKey: string) =>
    config.groups.filter((g) => g.projectKeys.includes(projectKey));

  function openProjectEditor(p?: ProjectView) {
    setFeedback(null);
    setModalError('');
    setShowAllTestBranches(false);
    if (!p) {
      setEditingProject({
        isNew: true,
        key: '',
        name: '',
        baseBranch: 'master',
        testBranches: ['test', 'dev'],
        availableBranches: ['master', 'main', 'test', 'dev', 'uat'],
        repos: [],
      });
      return;
    }
    const branchSet = new Set(['master', 'main', 'test', 'dev', p.baseBranch, ...p.testBranches]);
    setEditingProject({
      isNew: false,
      key: p.key,
      name: p.name,
      baseBranch: p.baseBranch,
      testBranches: [...p.testBranches],
      availableBranches: [...branchSet],
      repos: p.repos.map((r) => ({ role: r.role || '主仓库', path: r.path })),
    });
  }

  async function handleAddRepoByPicker() {
    if (!editingProject) return;
    setModalError('');
    try {
      const picked = await window.chatDevDesktop.pickDirectory({ title: '选择本地 Git 仓库目录' });
      if (picked.canceled || !picked.path) return;
      const git = await window.chatDevDesktop.inspectGitRepo(picked.path);
      const repoPath = git.ok && git.path ? git.path : picked.path;
      const repoName = git.ok && git.repoName ? git.repoName : '主仓库';
      const normPath = (v: string) => v.replace(/[\\/]+$/, '').toLowerCase();

      let duplicated = false;
      setEditingProject((prev) => {
        if (!prev) return prev;
        if (prev.repos.some((r) => normPath(r.path) === normPath(repoPath))) {
          duplicated = true;
          return prev;
        }
        const mergedBranches = [...new Set([...prev.availableBranches, ...(git.branches || [])])];
        const nextKey = prev.isNew && !prev.key
          ? repoName.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 16) || 'PROJECT'
          : prev.key;
        const nextName = prev.isNew && !prev.name ? repoName : prev.name;
        return {
          ...prev,
          key: nextKey,
          name: nextName,
          baseBranch: git.ok && git.suggestedBaseBranch && prev.repos.length === 0 ? git.suggestedBaseBranch : prev.baseBranch,
          testBranches: git.ok && git.suggestedTestBranches && prev.repos.length === 0 ? git.suggestedTestBranches : prev.testBranches,
          availableBranches: mergedBranches,
          repos: [...prev.repos, { role: repoName, path: repoPath }],
        };
      });
      if (duplicated) {
        setModalError('该仓库目录已在关联列表中');
      }
    } catch (e) {
      setModalError(`选择或识别仓库异常：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function handleSaveProject() {
    if (!editingProject) return;
    setSaving(true);
    setFeedback(null);
    setModalError('');
    try {
      const res = await window.chatDevDesktop.upsertProject({
        project: {
          key: editingProject.key.trim(),
          name: editingProject.name.trim(),
          baseBranch: editingProject.baseBranch,
          testBranches: editingProject.testBranches,
          repos: editingProject.repos,
        },
        expectedMtimeMs: config.files.groups.mtimeMs,
        reason: `project-edit:${editingProject.key.trim()}`,
      });
      if (!res.ok) {
        setModalError(res.error || '保存项目配置失败');
        return;
      }
      setEditingProject(null);
      if (res.config && res.backups && res.runtimeState) {
        onConfigUpdated({ config: res.config, backups: res.backups, runtimeState: res.runtimeState });
      }
      setFeedback({ kind: 'ok', text: '项目与仓库映射已原子保存并自动备份至 backups/。' });
    } catch (e) {
      setModalError(`保存项目配置异常：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setSaving(true);
    setFeedback(null);
    try {
      const res = await window.chatDevDesktop.deleteProject({
        key: deleteTarget.key,
        expectedMtimeMs: config.files.groups.mtimeMs,
      });
      const label = `${deleteTarget.name} (${deleteTarget.key})`;
      setDeleteTarget(null);
      if (!res.ok) {
        setFeedback({ kind: 'danger', text: res.error || '删除失败' });
        return;
      }
      if (res.config && res.backups && res.runtimeState) {
        onConfigUpdated({ config: res.config, backups: res.backups, runtimeState: res.runtimeState });
      }
      setFeedback({ kind: 'ok', text: `已移除业务项目「${label}」，原配置已自动备份。` });
    } catch (e) {
      setDeleteTarget(null);
      setFeedback({ kind: 'danger', text: `移除项目异常：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setSaving(false);
    }
  }

  const deleteLinkedGroups = deleteTarget ? linkedGroupsFor(deleteTarget.key) : [];
  const totalRepos = config.projects.reduce((sum, p) => sum + p.repos.length, 0);
  const missingRepos = config.projects.reduce((sum, p) => sum + p.repos.filter((r) => !r.exists).length, 0);

  return (
    <div className="stack">
      <div className="row-between">
        <div className="row-wrap">
          <span className="secondary">管理本机业务项目与 Git 仓库路径，供「群聊配置」按群关联使用。</span>
          <span className="pill">{config.projects.length} 个项目 · {totalRepos} 个仓库</span>
          {missingRepos > 0 && <span className="pill warn">{missingRepos} 个路径缺失</span>}
        </div>
        <button className="btn btn-primary btn-sm" onClick={() => openProjectEditor()}>
          <Plus size={14} /> 新增项目
        </button>
      </div>

      {feedback && <div className={`alert ${feedback.kind}`} style={{ padding: '10px 12px' }}>{feedback.text}</div>}

      {config.projects.length === 0 ? (
        <div className="card">
          <div className="card-header">
            <h3 className="card-title">
              <FolderGit2 size={15} /> 业务项目与本机仓库 · 0
            </h3>
          </div>
          <div className="card-body" style={{ padding: 0 }}>
            <div className="empty-state">
              <div>尚未配置任何业务项目。</div>
              <button className="btn btn-primary btn-sm" onClick={() => openProjectEditor()}>
                <Plus size={14} /> 新增第一个项目
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="project-list">
          {config.projects.map((p) => {
            const refs = linkedGroupsFor(p.key);
            const missingCount = p.repos.filter((r) => !r.exists).length;
            return (
              <div className="card project-card" key={p.key}>
                <div className="project-card-head">
                  <div className="project-title-row">
                    <FolderGit2 size={17} style={{ color: 'var(--accent-signal)', flexShrink: 0 }} />
                    <span className="project-title">{p.name}</span>
                    <span className="pill info mono">{p.key}</span>
                    {missingCount > 0 && <span className="pill warn">{missingCount} 个路径缺失</span>}
                  </div>
                  <div className="actions">
                    <button type="button" className="btn btn-sm" onClick={() => openProjectEditor(p)}>
                      <Pencil size={13} /> 编辑
                    </button>
                    <IconButton
                      icon={Trash2}
                      label="删除项目"
                      danger
                      onClick={() => setDeleteTarget(p)}
                    />
                  </div>
                </div>

                <div className="project-meta-row">
                  <div className="project-meta-group">
                    <span className="project-section-label">
                      <GitBranch size={13} /> 基线分支
                    </span>
                    <span className="pill mono">{p.baseBranch}</span>
                    <span className="project-section-label" style={{ marginLeft: 4 }}>测试分支</span>
                    {p.testBranches.length > 0 ? (
                      p.testBranches.map((b) => (
                        <span key={b} className="pill mono">{b}</span>
                      ))
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </div>
                  <span className="muted">
                    本地仓库 {p.repos.length} 个 · 关联群聊 {refs.length} 个
                  </span>
                </div>

                <div className="project-repo-list">
                  {p.repos.length === 0 ? (
                    <div className="muted" style={{ padding: '14px 16px' }}>
                      暂未配置仓库，点击右上角「编辑」添加。
                    </div>
                  ) : (
                    p.repos.map((r, i) => (
                      <div key={`${r.path}-${i}`} className={`project-repo-row${r.exists ? '' : ' missing'}`}>
                        <span className="project-repo-role" title={r.role || '仓库'}>{r.role || '仓库'}</span>
                        <div className="project-repo-path-cell">
                          {!r.exists && <span className="pill warn">路径不存在</span>}
                          <span className="mono project-repo-path" title={r.path}>{r.path}</span>
                        </div>
                        <CopyButton text={r.path} label="复制仓库路径" iconOnly />
                      </div>
                    ))
                  )}
                </div>

                <div className="project-groups-bar">
                  <span className="project-section-label">
                    <Users size={13} /> 关联群聊
                  </span>
                  {refs.length === 0 ? (
                    <span className="muted" style={{ fontSize: 12.5 }}>未关联群</span>
                  ) : (
                    refs.map((g) => (
                      <span key={g.key} className="pill">{g.name || g.chatId}</span>
                    ))
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 项目与仓库编辑弹窗 */}
      <Modal
        open={Boolean(editingProject)}
        onClose={() => setEditingProject(null)}
        closeDisabled={saving}
        closeOnBackdrop
        panelClassName="project-modal"
        title={
          <>
            <FolderGit2 size={16} style={{ color: 'var(--accent-signal)' }} />
            {editingProject?.isNew ? '新增业务项目' : '编辑业务项目'}
            {editingProject && !editingProject.isNew && <span className="pill info mono">{editingProject.key}</span>}
          </>
        }
      >
        {editingProject && (
          <>
            <div className="modal-body stack">
              {modalError && (
                <div className="alert danger" style={{ padding: '10px 12px' }}>
                  {modalError}
                </div>
              )}

              <div className="project-form-section">
                <div className="project-section-head">
                  <span className="project-section-title">
                    <GitBranch size={14} style={{ color: 'var(--accent-signal)' }} /> 基础信息与分支策略
                  </span>
                  {editingProject.isNew && (
                    <span className="muted" style={{ fontSize: 12 }}>支持先在下方添加仓库自动识别</span>
                  )}
                </div>
                <div className="project-section-body">
                  <div className="field-grid">
                    <div className="field">
                      <label>
                        项目代号
                        {editingProject.isNew && <span style={{ color: 'var(--danger)', marginLeft: 3 }}>*</span>}
                      </label>
                      <input
                        className="mono"
                        value={editingProject.key}
                        disabled={!editingProject.isNew}
                        onChange={(e) => setEditingProject({ ...editingProject, key: e.target.value.replace(/[^a-zA-Z0-9_-]/g, '') })}
                        placeholder="如 ORDERS"
                      />
                    </div>
                    <div className="field">
                      <label>项目名称</label>
                      <input
                        value={editingProject.name}
                        onChange={(e) => setEditingProject({ ...editingProject, name: e.target.value })}
                        placeholder="如 订单系统"
                      />
                    </div>
                    <div className="field">
                      <label>基线分支</label>
                      <select
                        value={editingProject.baseBranch}
                        onChange={(e) => setEditingProject({ ...editingProject, baseBranch: e.target.value })}
                      >
                        {editingProject.availableBranches.map((b) => <option key={b} value={b}>{b}</option>)}
                      </select>
                    </div>
                    <div className="field">
                      <label>测试合入分支</label>
                      <div className="row-wrap">
                        {(() => {
                          const all = editingProject.availableBranches;
                          const visible = showAllTestBranches
                            ? all
                            : all.filter((b, i) => i < 8 || editingProject.testBranches.includes(b));
                          const hiddenCount = all.length - visible.length;
                          return (
                            <>
                              {visible.map((b) => {
                                const sel = editingProject.testBranches.includes(b);
                                return (
                                  <ChipToggle
                                    key={b}
                                    selected={sel}
                                    label={b}
                                    onClick={() => setEditingProject({
                                      ...editingProject,
                                      testBranches: sel
                                        ? editingProject.testBranches.filter((x) => x !== b)
                                        : [...editingProject.testBranches, b],
                                    })}
                                  />
                                );
                              })}
                              {all.length > 8 && (
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-xs"
                                  onClick={() => setShowAllTestBranches((v) => !v)}
                                >
                                  {showAllTestBranches ? '收起' : `展开全部 ${all.length} 个分支${hiddenCount > 0 ? `（含其余 ${hiddenCount} 个）` : ''}`}
                                </button>
                              )}
                            </>
                          );
                        })()}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="project-form-section">
                <div className="project-section-head">
                  <span className="project-section-title">
                    <FolderGit2 size={14} style={{ color: 'var(--accent-signal)' }} /> 关联仓库列表
                    <span className="pill">{editingProject.repos.length}</span>
                  </span>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={saving}
                    onClick={() => void handleAddRepoByPicker()}
                  >
                    <FolderOpen size={13} /> 选择本地仓库
                  </button>
                </div>

                {editingProject.repos.length === 0 ? (
                  <div className="project-repo-empty">
                    <FolderOpen size={20} style={{ opacity: 0.65 }} />
                    <div style={{ fontWeight: 550, color: 'var(--ink-800)' }}>暂未添加本地 Git 仓库</div>
                    <div>选择本地 Git 仓库后将自动填充项目名称与现存分支，无需手敲路径</div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={saving}
                      onClick={() => void handleAddRepoByPicker()}
                    >
                      <Plus size={13} /> 添加第一个仓库
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="project-edit-repo-head">
                      <span>仓库名称</span>
                      <span>本地目录路径</span>
                      <span aria-hidden="true" />
                    </div>
                    <div className="project-repo-list">
                      {editingProject.repos.map((r, idx) => (
                        <div key={`${r.path}-${idx}`} className="project-edit-repo-row">
                          <input
                            className="project-role-input"
                            value={r.role}
                            aria-label={`仓库名称 ${idx + 1}`}
                            placeholder="如：后台管理前端"
                            onChange={(e) => setEditingProject({
                              ...editingProject,
                              repos: editingProject.repos.map((item, i) => (i === idx ? { ...item, role: e.target.value } : item)),
                            })}
                          />
                          <span className="mono project-repo-path" title={r.path}>{r.path}</span>
                          <IconButton
                            icon={Trash2}
                            danger
                            label="移除仓库"
                            onClick={() => setEditingProject({
                              ...editingProject,
                              repos: editingProject.repos.filter((_, i) => i !== idx),
                            })}
                          />
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </div>
            <div className="modal-footer">
              <span className="muted" style={{ fontSize: 12 }}>保存后将自动备份配置，绝不修改本地代码仓库</span>
              <div className="row">
                <button type="button" className="btn" disabled={saving} onClick={() => setEditingProject(null)}>取消</button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={saving || !editingProject.key.trim()}
                  onClick={() => void handleSaveProject()}
                >
                  <Save size={14} /> {saving ? '保存中...' : '保存项目'}
                </button>
              </div>
            </div>
          </>
        )}
      </Modal>

      {/* 删除项目二次确认（带关联群聊影响提醒） */}
      <Modal
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        closeDisabled={saving}
        closeOnBackdrop
        showCloseButton={false}
        title="确认移除业务项目"
      >
        {deleteTarget && (
          <>
            <div className="modal-body stack-sm">
              <div>确定要从本机配置移除项目 <strong>{deleteTarget.name} ({deleteTarget.key})</strong> 吗？</div>
              {deleteLinkedGroups.length > 0 && (
                <div className="alert warn" style={{ padding: '10px 12px' }}>
                  当前有 {deleteLinkedGroups.length} 个群聊关联了该项目：{deleteLinkedGroups.map((g) => g.name || g.chatId).join('、')}。移除后这些群将不再注入该项目的仓库路径。
                </div>
              )}
              <div className="muted" style={{ fontSize: 12 }}>
                仅修改本机 groups.json 并自动备份至 backups/，绝不会删除本地代码仓库文件。
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn" disabled={saving} onClick={() => setDeleteTarget(null)}>取消</button>
              <button className="btn btn-danger" disabled={saving} onClick={() => void handleConfirmDelete()}>确认移除</button>
            </div>
          </>
        )}
      </Modal>
    </div>
  );
}
