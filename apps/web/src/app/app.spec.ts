import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { App } from './app';
import { routes } from './app.routes';

describe('Dashboard shell', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [provideRouter(routes)],
    }).compileComponents();
  });

  it('renders the sidebar logo link and primary navigation inside the shell', async () => {
    const harness = await RouterTestingHarness.create('/');
    const root = harness.fixture.nativeElement as HTMLElement;

    expect(root.querySelector('a[href="/"] img')?.getAttribute('alt')).toBe('Detektive home');

    const navLinks = Array.from(root.querySelectorAll('nav[aria-label="Main"] a')).map((el) =>
      el.textContent.trim(),
    );
    expect(navLinks).toEqual(['Overview', 'Reviews', 'Suppressions', 'Benchmarks', 'Settings']);
    expect(root.querySelector('h1')?.textContent).toContain('Overview');
    expect(root.textContent).toContain('No reviews ingested yet');
  });

  it('navigates between shell sections and updates the top bar title', async () => {
    const harness = await RouterTestingHarness.create('/reviews');
    const root = harness.fixture.nativeElement as HTMLElement;
    expect(root.querySelector('h1')?.textContent).toContain('Reviews');
    expect(root.querySelector('header')?.textContent).toContain('Reviews');

    await harness.navigateByUrl('/suppressions');
    expect(root.querySelector('h1')?.textContent).toContain('Suppressions');
    expect(root.querySelector('header')?.textContent).toContain('Suppressions');

    await harness.navigateByUrl('/benchmarks');
    expect(root.querySelector('h1')?.textContent).toContain('Benchmarks');

    await harness.navigateByUrl('/settings');
    expect(root.querySelector('h1')?.textContent).toContain('Settings');
  });

  it('toggles the mobile navigation drawer via the header menu button', async () => {
    const harness = await RouterTestingHarness.create('/');
    const root = harness.fixture.nativeElement as HTMLElement;
    const toggleBtn = root.querySelector<HTMLButtonElement>(
      'button[aria-controls="dashboard-sidebar"]',
    );
    expect(toggleBtn).not.toBeNull();
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');

    toggleBtn?.click();
    harness.fixture.detectChanges();
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');

    const closeBtn = root.querySelector<HTMLButtonElement>(
      'button[aria-label="Close navigation menu"]',
    );
    closeBtn?.click();
    harness.fixture.detectChanges();
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
  });
});
