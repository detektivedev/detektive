import { ChangeDetectionStrategy, Component } from '@angular/core';

@Component({
  selector: 'app-benchmarks',
  templateUrl: './benchmarks.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Benchmarks {}
