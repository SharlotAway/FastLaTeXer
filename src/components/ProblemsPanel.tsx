import type { Diagnostic } from '../types';
import { useText } from '../preferences';
import { basename, projectRelativePath } from '../path';

export default function ProblemsPanel({
  root,
  diagnostics,
  onJump,
}: {
  root: string | null;
  diagnostics: Diagnostic[];
  onJump: (d: Diagnostic) => void;
}) {
  const t = useText();
  if (!diagnostics.length) {
    return <div className="problems problems-empty">{t('没有错误或警告 ✓', 'No errors or warnings ✓')}</div>;
  }
  return (
    <div className="problems">
      {diagnostics.map((d, i) => (
        <div
          key={i}
          className={'problem-row ' + d.severity}
          onClick={() => onJump(d)}
          title={d.raw || d.message}
        >
          <span className={'problem-sev ' + d.severity}>{d.severity === 'error' ? '✖' : '⚠'}</span>
          <span className="problem-msg">{d.message}</span>
          <span className="problem-loc" title={d.file}>
            {(root && projectRelativePath(root, d.file)) ?? basename(d.file)}
            {d.line ? `:${d.line}` : ''}
          </span>
        </div>
      ))}
    </div>
  );
}
