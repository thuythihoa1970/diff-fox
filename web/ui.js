import {
  Sparkles,
  Sun,
  Server,
  PlugZap,
  Unplug,
  Github,
  GitPullRequest,
  GitBranch,
  GitCompareArrows,
  FolderOpen,
  ClipboardCheck,
  CircleHelp,
  X,
  FileDiff,
  FileCode2,
  Workflow,
  Search,
  Expand,
  Shrink,
  Target,
  Network,
  Pencil,
  ChevronRight,
  Check,
  Plus,
  Minus,
  Scan,
  MessageSquare,
  ListChecks,
  Files,
  NotebookPen,
  Download,
  Copy,
  CircleAlert,
  CircleCheck,
  CircleDot,
  CheckCheck,
  Info,
  CodeXml,
  Trash2,
  Eye,
  TriangleAlert,
  Split,
  Undo2,
  FlaskConical,
  SquareFunction,
  Braces,
  GitMerge,
  Route,
  Focus,
  BookOpen,
  Terminal,
  Upload,
  FolderGit2,
  ListTree,
  FileText,
  RotateCcw,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  LogOut,
  ArrowLeft,
  ChevronsDownUp,
  MessageSquarePlus,
  Database,
} from 'lucide';
const glyphs = {
  Sparkles,
  Sun,
  Server,
  PlugZap,
  Unplug,
  Github,
  GitPullRequest,
  GitBranch,
  GitCompareArrows,
  FolderOpen,
  ClipboardCheck,
  CircleHelp,
  X,
  FileDiff,
  FileCode2,
  Workflow,
  Search,
  Expand,
  Shrink,
  Target,
  Network,
  Pencil,
  ChevronRight,
  Check,
  Plus,
  Minus,
  Scan,
  MessageSquare,
  ListChecks,
  Files,
  NotebookPen,
  Download,
  Copy,
  CircleAlert,
  CircleCheck,
  CircleDot,
  CheckCheck,
  Info,
  CodeXml,
  Trash2,
  Eye,
  TriangleAlert,
  Split,
  Undo2,
  FlaskConical,
  SquareFunction,
  Braces,
  GitMerge,
  Route,
  Focus,
  BookOpen,
  Terminal,
  Upload,
  FolderGit2,
  ListTree,
  FileText,
  RotateCcw,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  LogOut,
  ArrowLeft,
  ChevronsDownUp,
  MessageSquarePlus,
  Database,
};

export const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
export const $ = (selector) => document.querySelector(selector);
function svg([tag, attrs, children = []]) {
  return (
    '<' +
    tag +
    ' ' +
    Object.entries(attrs)
      .map(([k, v]) => k + '="' + esc(v) + '"')
      .join(' ') +
    '>' +
    children.map(svg).join('') +
    '</' +
    tag +
    '>'
  );
}
export function ico(name, size = 18) {
  const [tag, attrs, children] = glyphs[name];
  return svg([
    tag,
    { ...attrs, width: size, height: size, 'stroke-width': 1.85, 'aria-hidden': true },
    children,
  ]);
}
export const btn = (action, text, icon = '', cls = '', extra = '') =>
  `<button type="button" data-action="${action}" class="btn ${cls}" ${extra}>${icon ? ico(icon) : ''}${text}</button>`;
export const ib = (action, title, icon, extra = '') =>
  btn(action, '', icon, 'icon', `title="${title}" aria-label="${title}" ${extra}`);
export const basename = (path) => path.split('/').at(-1);
export const states = { added: 'Added', modified: 'Modified', removed: 'Removed', same: 'Unchanged' };
export function getStates(lang = 'en') {
  return lang === 'vi'
    ? { added: 'Thêm mới', modified: 'Đã sửa', removed: 'Đã xoá', same: 'Không đổi' }
    : states;
}
export const logo = `<svg width="36" height="36" viewBox="0 0 42 42" fill="none" aria-hidden="true">
  <path d="M3 3L15 11H27L39 3L36 24L21 38L6 24Z" fill="#6550ec"/>
  <path d="M3 3L18 20L6 24Z" fill="#9987ff"/><path d="M39 3L24 20L36 24Z" fill="#4731bc"/>
  <path d="M6 24L17 21L21 36L10 30Z" fill="#b5a8ff"/><path d="M36 24L25 21L21 36L32 30Z" fill="#907afa"/>
  <path d="M8 19L17 22L19 27L13 25Z M34 19L25 22L23 27L29 25Z" fill="white"/>
  <path d="M17 31L25 31L21 38Z" fill="#2f226d"/></svg>`;
