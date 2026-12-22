import type { TicketAnswers, ticketFields } from '@/lib/helpdesk-form';
import { FormDate, FormField, FormSelect } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

/**
 * The red star for a field the ticket cannot be raised without.
 * A plain `<span>` element, not a component: `FormField` treats only plain text elements as part of the label.
 */
export const requiredMark = <span className="intake-required" aria-hidden="true">*</span>;

export function HelpdeskFields({ fields, answers, onChange }: {
  fields: ReturnType<typeof ticketFields>;
  answers: TicketAnswers;
  onChange: (key: string, value: string | string[]) => void;
}) {
  return <div className="form-grid">
    {fields.map((item, index) => {
      const answer = answers[item.key];
      const value = typeof answer === 'string' ? answer : '';
      const change = (next: string) => onChange(item.key, next);
      const need = item.required ? requiredMark : null;
      if (item.kind === 'multi') {
        const chosen = Array.isArray(answer) ? answer : [];
        const choices = item.choices ?? [];
        const all = chosen.length === choices.length;
        return <fieldset className="form-grid-wide helpdesk-multi" key={item.key}>
          <legend>{item.label} {need}</legend>
          <Button variant="link" type="button" size="sm" onClick={() => onChange(item.key, all ? [] : [...choices])}>{all ? 'Clear all' : 'Select all'}</Button>
          <div className="form-grid">{choices.map(choice =>
            <label key={choice}><input type="checkbox" checked={chosen.includes(choice)}
              onChange={event => onChange(item.key, event.target.checked ? [...chosen, choice] : chosen.filter(value => value !== choice))} />{choice}</label>)}</div>
        </fieldset>;
      }
      return <div key={item.key} className={item.wide || (item.section && item.section !== fields[index - 1]?.section) ? 'form-grid-wide' : undefined}>
        {item.section && item.section !== fields[index - 1]?.section && <h4 className="helpdesk-field-heading">{item.section}</h4>}
        <FormField>{item.label} {need}
          {item.kind === 'select' ? <FormSelect required={item.required} value={value} onValueChange={change}>
            <option value="" disabled={item.required}>Select</option>
            {item.choices?.map(choice => <option key={choice} value={choice}>{choice}</option>)}
          </FormSelect> : item.kind === 'date' ? <FormDate required={item.required} value={value} onValueChange={change} />
            : item.kind === 'textarea' ? <Textarea required={item.required} value={value} rows={3} maxLength={4000} placeholder={item.placeholder} onChange={event => change(event.target.value)} />
            : <Input required={item.required} type={item.kind === 'email' ? 'email' : item.kind === 'phone' ? 'tel' : 'text'}
              value={value} maxLength={item.maxLength ?? (item.kind === 'emails' ? 1000 : 240)} placeholder={item.placeholder} onChange={event => change(event.target.value)} />}
          {item.hint && <span className="field-help">{item.hint}</span>}
        </FormField>
      </div>;
    })}
  </div>;
}
