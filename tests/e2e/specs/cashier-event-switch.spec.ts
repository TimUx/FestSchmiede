import { test, expect } from '@playwright/test';

test('Kasse: Veranstaltungswechsel leert Name und Warenkorb', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('verein_token', 'ui-test-token'));
  const buildEvent = (id: string, name: string, date: string) => ({
    id, name, date, startTime: '10:00', endTime: '22:00', isActive: true,
    cashierActive: true, onlineOrdersActive: true, ordersClosed: false,
  });
  const buildFood = (id: string, eventId: string, name: string) => ({
    id, eventId, name, description: null, price: 5, imageUrl: null,
    sortOrder: 1, active: true, soldOut: false, maxQuantity: null,
  });
  const responses: Record<string, unknown> = {
    '/api/public/routing-config': { scope: 'tenant', basename: '', apiBasePath: '/api', tenantSlug: null },
    '/api/auth/me': {
      id: 'user-test', firstName: 'Test', lastName: 'Kasse', role: 'STAFF',
      permissions: ['orders.view', 'orders.manage'],
    },
    '/api/public/tenant': { id: 'tenant-test', name: 'Testverein', slug: 'test', status: 'ACTIVE' },
    '/api/public/club': { clubName: 'Testverein' },
    '/api/public/platform': {},
    '/api/staff/events': [
      buildEvent('event-a', 'Sommerfest', '2030-07-01'),
      buildEvent('event-b', 'Herbstfest', '2030-10-01'),
    ],
    '/api/staff/events/event-a/food-items': [buildFood('food-a', 'event-a', 'Bratwurst')],
    '/api/staff/events/event-b/food-items': [buildFood('food-b', 'event-b', 'Zwiebelkuchen')],
  };
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path in responses) await route.fulfill({ json: responses[path] });
    else await route.fulfill({ status: 404, json: { error: `Unmocked endpoint: ${path}` } });
  });

  await page.goto('/service/bestellung');
  await expect(page.getByText('Bratwurst', { exact: true })).toBeVisible();
  const name = page.getByLabel('Name (optional)');
  await name.fill('Erika Beispiel');
  await expect(name).toHaveValue('Erika Beispiel');

  await page.getByRole('combobox', { name: /Veranstaltung/ }).first().click();
  await page.getByRole('option', { name: /Herbstfest/ }).click();

  await expect(page.getByText('Zwiebelkuchen', { exact: true })).toBeVisible();
  await expect(name).toHaveValue('');
});
