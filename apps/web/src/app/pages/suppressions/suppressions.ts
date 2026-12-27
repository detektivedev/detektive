import { ChangeDetectionStrategy, Component } from '@angular/core';

@Component({
  selector: 'app-suppressions',
  templateUrl: './suppressions.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Suppressions {}
