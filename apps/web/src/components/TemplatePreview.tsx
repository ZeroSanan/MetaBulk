import { renderTemplate } from '../lib';
import type { Template, TemplateValues } from '../types';
import WaText from './WaText';

export default function TemplatePreview({ template, values }: { template: Template; values?: TemplateValues }) {
  const r = renderTemplate(template, values);
  return (
    <div className="tpl-preview">
      <div className="bubble out">
        {r.headerMedia ? <div className="tpl-media">{values?.headerMediaLink ? `🖼 ${r.headerMedia}: ${values.headerMediaLink}` : `[${r.headerMedia} header]`}</div> : r.header && <div className="tpl-header"><WaText text={r.header} /></div>}
        <div className="tpl-body"><WaText text={r.body} /></div>
        {r.footer && <div className="tpl-footer">{r.footer}</div>}
      </div>
      {r.buttons.length > 0 && <div className="tpl-buttons">{r.buttons.map((b, i) => <div key={i} className="tpl-button">{b}</div>)}</div>}
    </div>
  );
}
