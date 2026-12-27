import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';

interface SummaryMetric {
  readonly label: string;
  readonly value: string;
  readonly detail: string;
}

@Component({
  selector: 'app-overview',
  imports: [RouterLink],
  templateUrl: './overview.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Overview {
  protected readonly metrics: readonly SummaryMetric[] = [
    { label: 'Reviews', value: '0', detail: 'Ingested pull request runs' },
    { label: 'Posted findings', value: '0', detail: 'Above confidence floor' },
    { label: 'Verified fixes', value: '—', detail: 'Passed isolated test runs' },
    { label: 'Suppressed noise', value: '0', detail: 'Inline or learned dismissals' },
  ];
}
