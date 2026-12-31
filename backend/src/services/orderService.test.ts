import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AppError } from '../middleware/errorHandler';

const mockFindByEvent = vi.fn();
const mockFindByOrderNumber = vi.fn();
const mockFindByCustomerLastName = vi.fn();
const mockGetActive = vi.fn();
const mockFindLatestByResources = vi.fn();
const mockFindByResource = vi.fn();
const mockCreateOrder = vi.fn();
const mockGetNextOrderNumber = vi.fn();
const mockCreateCustomer = vi.fn();
const mockFindByEventFood = vi.fn();
const mockIsPaymentAvailable = vi.fn();
const mockFindById = vi.fn();
const mockDeleteOrder = vi.fn();
const mockGetStats = vi.fn();
const mockFindByEmailConfirmToken = vi.fn();
const mockMarkEmailConfirmed = vi.fn();
const mockSetReleasedToKitchen = vi.fn();

vi.mock('../repositories', () => ({
  orderRepository: {
    getStats: (...args: unknown[]) => mockGetStats(...args),
    findByEmailConfirmToken: (...args: unknown[]) => mockFindByEmailConfirmToken(...args),
    markEmailConfirmed: (...args: unknown[]) => mockMarkEmailConfirmed(...args),
    setReleasedToKitchen: (...args: unknown[]) => mockSetReleasedToKitchen(...args),
    findById: (...args: unknown[]) => mockFindById(...args),
    delete: (...args: unknown[]) => mockDeleteOrder(...args),
    findByEvent: (...args: unknown[]) => mockFindByEvent(...args),
    findByOrderNumber: (...args: unknown[]) => mockFindByOrderNumber(...args),
    findByCustomerLastName: (...args: unknown[]) => mockFindByCustomerLastName(...args),
    create: (...args: unknown[]) => mockCreateOrder(...args),
    getNextOrderNumber: (...args: unknown[]) => mockGetNextOrderNumber(...args),
  },
  customerRepository: {
    create: (...args: unknown[]) => mockCreateCustomer(...args),
  },
  foodItemRepository: {
    findByEvent: (...args: unknown[]) => mockFindByEventFood(...args),
  },
}));

vi.mock('../../modules/payment/repositories/paymentRepository', () => ({
  paymentRepository: {
    findLatestByResources: (...args: unknown[]) => mockFindLatestByResources(...args),
    findByResource: (...args: unknown[]) => mockFindByResource(...args),
  },
}));

vi.mock('./eventService', () => ({
  eventService: {
    getActive: () => mockGetActive(),
    getPickupEvent: async (id: string) => {
      const event = await mockGetActive();
      return { ...event, id };
    },
    getStaffPickupEvent: async (id: string) => {
      const event = await mockGetActive();
      return { ...event, id };
    },
    getOrderableById: async (id: string, _channel: string) => {
      const event = await mockGetActive();
      return { ...event, id, onlineOrdersActive: true, cashierActive: true, ordersClosed: false };
    },
  },
}));

vi.mock('../core/extensionPoints', () => ({
  getPaymentServiceRegistry: () => ({
    isAvailable: (...args: unknown[]) => mockIsPaymentAvailable(...args),
    createCheckout: vi.fn(),
  }),
  getPayableResourceRegistry: vi.fn(),
}));

vi.mock('../socket', () => ({
  emitOrderCreated: vi.fn(),
  emitOrderUpdate: vi.fn(),
  emitOrderDeleted: vi.fn(),
}));

vi.mock('../platform/bootstrap', () => ({
  hookSystem: { emit: vi.fn(), emitAsync: vi.fn() },
}));

vi.mock('./clubService', () => ({
  clubService: {
    getOrderSettings: vi.fn().mockResolvedValue({
      cancellationDeadlineHours: 24,
      cancellationDeadlineUnit: 'hours',
      fields: {
        firstNameRequired: true,
        lastNameRequired: true,
        emailRequired: false,
        phoneRequired: false,
      },
    }),
    getCancellationSettings: vi.fn(),
  },
}));

import { orderService } from './orderService';
import { hookSystem } from '../platform/bootstrap';
import { CORE_HOOKS } from '../platform/types';
import { emitOrderDeleted } from '../socket';

const eventDate = new Date('2026-07-11T00:00:00.000Z');

function buildOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: 'order-1',
    lookupToken: 'token-1',
    eventId: 'event-1',
    orderNumber: 42,
    orderDate: eventDate,
    source: 'CASHIER',
    status: 'NEW',
    totalPrice: 10,
    releasedToKitchen: true,
    createdAt: new Date('2026-07-11T12:00:00.000Z'),
    readyAt: null,
    pickedUpAt: null,
    cancelledAt: null,
    customer: null,
    event: { date: eventDate, startTime: '18:00' },
    items: [
      {
        id: 'item-1',
        foodItemId: 'food-1',
        quantity: 1,
        unitPrice: 10,
        lineTotal: 10,
        foodItem: { name: 'Bratwurst' },
      },
    ],
    ...overrides,
  };
}

describe('orderService.getByEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindLatestByResources.mockResolvedValue(new Map());
  });

  describe('orderService.delete', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      mockDeleteOrder.mockResolvedValue(undefined);
    });

    it.each(['NEW', 'IN_PROGRESS', 'READY', 'PICKED_UP', 'CANCELLED'])(
      'permanently deletes a %s order without payment changes or cancellation hooks',
      async (status) => {
        mockFindById.mockResolvedValue(buildOrder({ status }));

        await orderService.delete('order-1', 'admin-1');

        expect(mockDeleteOrder).toHaveBeenCalledWith('order-1');
        expect(emitOrderDeleted).toHaveBeenCalledWith('event-1', 'order-1');
        expect(mockFindByResource).not.toHaveBeenCalled();
        expect(hookSystem.emitAsync).not.toHaveBeenCalled();
      }
    );

    it('rejects unknown and foreign-tenant orders', async () => {
      mockFindById.mockResolvedValue(null);

      await expect(orderService.delete('foreign-order')).rejects.toMatchObject({ statusCode: 404 });

      expect(mockDeleteOrder).not.toHaveBeenCalled();
      expect(emitOrderDeleted).not.toHaveBeenCalled();
    });

    it('does not announce a failed deletion', async () => {
      mockFindById.mockResolvedValue(buildOrder());
      mockDeleteOrder.mockRejectedValueOnce(new Error('Database unavailable'));

      await expect(orderService.delete('order-1')).rejects.toThrow('Database unavailable');

      expect(emitOrderDeleted).not.toHaveBeenCalled();
    });
  });

  it('liefert Kassenbestellungen auch ohne freigegebene Zahlung', async () => {
    const cashierOrder = buildOrder({ id: 'cashier-1', source: 'CASHIER' });
    const onlineOrder = buildOrder({
      id: 'online-1',
      source: 'ONLINE',
      releasedToKitchen: false,
      customer: { firstName: 'Max', lastName: 'Mustermann', email: null, phone: null },
    });
    mockFindByEvent.mockResolvedValue([cashierOrder, onlineOrder]);

    const result = await orderService.getByEvent('event-1');

    expect(result.map((o) => o.id)).toEqual(['cashier-1', 'online-1']);
  });

  it('liefert Online-Bestellungen auch ohne Küchenfreigabe für den Mitarbeiterbereich', async () => {
    const onlineOrder = buildOrder({
      id: 'online-1',
      source: 'ONLINE',
      releasedToKitchen: false,
      customer: { firstName: 'Max', lastName: 'Mustermann', email: null, phone: null },
    });
    mockFindByEvent.mockResolvedValue([onlineOrder]);

    const result = await orderService.getByEvent('event-1');

    expect(result).toHaveLength(1);
    expect(result[0]?.paymentLabel).toBe('Bar vor Ort');
  });

  it('filtert bei kitchenOnly nur freigegebene Bestellungen', async () => {
    const released = buildOrder({ id: 'released-1', releasedToKitchen: true });
    const pending = buildOrder({ id: 'pending-1', source: 'ONLINE', releasedToKitchen: false });
    mockFindByEvent.mockResolvedValue([released, pending]);

    const result = await orderService.getByEvent('event-1', undefined, { kitchenOnly: true });

    expect(result.map((o) => o.id)).toEqual(['released-1']);
  });

  it('liefert Bestellungen auch wenn Payment-Sessions nicht geladen werden können', async () => {
    const order = buildOrder({ id: 'online-1', source: 'ONLINE', releasedToKitchen: false });
    mockFindByEvent.mockResolvedValue([order]);
    mockFindLatestByResources.mockRejectedValue(new Error('relation "payments" does not exist'));

    const result = await orderService.getByEvent('event-1');

    expect(result).toHaveLength(1);
    expect(result[0]?.paymentLabel).toBe('Bar vor Ort');
  });
});

describe('orderService.getStats', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('delegates event statistics to database aggregations without loading full orders', async () => {
    const expected = {
      totalOrders: 2, openOrders: 2, readyOrders: 0, pickedUpOrders: 0,
      revenue: 20, popularDishes: [], avgProcessingMinutes: 0,
      dishQuantities: [{ foodItemId: 'food-1', name: 'Bratwurst', totalQuantity: 2, outstandingQuantity: 2 }],
    };
    mockGetStats.mockResolvedValue(expected);
    expect(await orderService.getStats('event-1')).toEqual(expected);
    expect(mockGetStats).toHaveBeenCalledWith('event-1');
    expect(mockFindByEvent).not.toHaveBeenCalled();
  });
});

describe('orderService.createOnlineOrder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetActive.mockResolvedValue({
      id: 'event-1',
      date: eventDate,
      startTime: '18:00',
      isActive: true,
      ordersClosed: false,
      onlineOrdersActive: true,
      cashierActive: true,
    });
    mockFindByEventFood.mockResolvedValue([
      {
        id: 'food-1',
        eventId: 'event-1',
        name: 'Bratwurst',
        description: null,
        price: 4.5,
        imageUrl: null,
        sortOrder: 0,
        active: true,
        soldOut: false,
        maxQuantity: null,
      },
    ]);
    mockGetNextOrderNumber.mockResolvedValue(7);
    mockCreateCustomer.mockResolvedValue({ id: 'customer-1' });
    mockCreateOrder.mockImplementation(async (data: Record<string, unknown>) => {
      const base = buildOrder({
        id: 'online-new',
        source: 'ONLINE',
        orderNumber: data.orderNumber as number,
        releasedToKitchen: false,
        customer: { firstName: 'Max', lastName: 'Mustermann', email: null, phone: null },
      });
      return {
        ...base,
        eventId: data.eventId,
        orderDate: data.orderDate,
        totalPrice: data.totalPrice,
      };
    });
    mockFindByResource.mockResolvedValue(null);
    mockIsPaymentAvailable.mockResolvedValue(false);
  });

  it('legt Bar-Bestellungen an, wenn Payment-Verfügbarkeit fehlschlägt', async () => {
    mockIsPaymentAvailable.mockRejectedValue(new Error('decryption failed'));

    const result = await orderService.createOnlineOrder({
      eventId: 'event-1',
      firstName: 'Max',
      lastName: 'Mustermann',
      items: [{ foodItemId: 'food-1', quantity: 1 }],
    });

    expect(result.id).toBe('online-new');
    expect(result.paymentLabel).toBe('Bar vor Ort');
    expect(mockCreateOrder).toHaveBeenCalled();
  });

  it('meldet eine Online-Bestellung direkt nach dem Eingang, noch vor der Küchenfreigabe', async () => {
    const result = await orderService.createOnlineOrder({
      eventId: 'event-1',
      firstName: 'Max',
      lastName: 'Mustermann',
      email: 'max@example.de',
      items: [{ foodItemId: 'food-1', quantity: 1 }],
    });

    expect(hookSystem.emitAsync).toHaveBeenCalledWith(
      CORE_HOOKS.ORDER_SUBMITTED,
      expect.objectContaining({
        id: result.id,
        source: 'ONLINE',
        releasedToKitchen: false,
      })
    );
    expect(hookSystem.emitAsync).not.toHaveBeenCalledWith(
      CORE_HOOKS.ORDER_CREATED,
      expect.anything()
    );
  });
});

describe('orderService.lookupByNumberAndName', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetActive.mockResolvedValue({ id: 'event-1', date: eventDate });
    mockFindByResource.mockResolvedValue(null);
  });

  it('findet Vor-Ort-Bestellungen nur anhand der Nummer', async () => {
    mockFindByOrderNumber.mockResolvedValue(buildOrder({ source: 'CASHIER', customer: null }));

    const result = await orderService.lookupByNumberAndName('event-1', 42);

    expect(result.orderNumber).toBe(42);
    expect(result.source).toBe('CASHIER');
  });

  it('verlangt bei Online-Bestellungen mit Kunde einen Nachnamen', async () => {
    mockFindByOrderNumber.mockResolvedValue(
      buildOrder({
        source: 'ONLINE',
        customer: { firstName: 'Max', lastName: 'Mustermann', email: null, phone: null },
      })
    );

    await expect(orderService.lookupByNumberAndName('event-1', 42)).rejects.toEqual(
      new AppError(400, 'Nachname erforderlich')
    );
  });

  it('lehnt falschen Nachnamen bei Online-Bestellungen ab', async () => {
    mockFindByOrderNumber.mockResolvedValue(
      buildOrder({
        source: 'ONLINE',
        customer: { firstName: 'Max', lastName: 'Mustermann', email: null, phone: null },
      })
    );

    await expect(orderService.lookupByNumberAndName('event-1', 42, 'Falsch')).rejects.toEqual(
      new AppError(404, 'Bestellung nicht gefunden')
    );
  });
});

describe('orderService.lookupByNumber (Staff-Abholung)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetActive.mockResolvedValue({ id: 'event-1', date: eventDate });
    mockFindByResource.mockResolvedValue(null);
  });

  it('findet Online-Bestellungen ohne Nachnamen und liefert den Kundennamen zur Kontrolle', async () => {
    mockFindByOrderNumber.mockResolvedValue(
      buildOrder({
        source: 'ONLINE',
        customer: { firstName: 'Max', lastName: 'Mustermann', email: null, phone: null },
      })
    );

    const result = await orderService.lookupByNumber('event-1', 42);

    expect(result.orderNumber).toBe(42);
    expect(result.customer?.lastName).toBe('Mustermann');
  });

  it('meldet unbekannte Abholnummern mit Nummer', async () => {
    mockFindByOrderNumber.mockResolvedValue(null);

    await expect(orderService.lookupByNumber('event-1', 7)).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('orderService.searchByLastName (Staff-Abholung)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetActive.mockResolvedValue({ id: 'event-1', date: eventDate });
    mockFindByResource.mockResolvedValue(null);
  });

  it('liefert alle Bestellungen zum Nachnamen, damit das Personal die richtige auswählt', async () => {
    mockFindByCustomerLastName.mockResolvedValue([
      buildOrder({
        id: 'order-1',
        orderNumber: 12,
        source: 'ONLINE',
        customer: { firstName: 'Max', lastName: 'Mustermann', email: null, phone: null },
      }),
      buildOrder({
        id: 'order-2',
        orderNumber: 27,
        source: 'ONLINE',
        customer: { firstName: 'Erika', lastName: 'Mustermann', email: null, phone: null },
      }),
    ]);

    const result = await orderService.searchByLastName('event-1', '  muster ');

    expect(mockFindByCustomerLastName).toHaveBeenCalledWith('event-1', expect.any(Date), 'muster', 25);
    expect(result.map((o) => o.orderNumber)).toEqual([12, 27]);
    expect(result[1].customer?.firstName).toBe('Erika');
  });

  it('liefert eine leere Liste, wenn kein Nachname passt', async () => {
    mockFindByCustomerLastName.mockResolvedValue([]);

    await expect(orderService.searchByLastName('event-1', 'Unbekannt')).resolves.toEqual([]);
  });
});

describe('orderService.confirmOnlineOrderEmail', () => {
  const token = 'a'.repeat(64);

  beforeEach(() => {
    vi.clearAllMocks();
    const order = buildOrder({ source: 'ONLINE', releasedToKitchen: false });
    mockFindByEmailConfirmToken.mockResolvedValue(order);
    mockFindById.mockResolvedValue(order);
    mockMarkEmailConfirmed.mockResolvedValue(true);
    mockFindByResource.mockResolvedValue(null);
  });

  it('gibt die Bestellung ohne Online-Zahlung an die Küche frei', async () => {
    const result = await orderService.confirmOnlineOrderEmail(token);

    expect(result).toMatchObject({ alreadyConfirmed: false, awaitingPayment: false });
    expect(mockSetReleasedToKitchen).toHaveBeenCalledWith('order-1', true);
  });

  it('gibt bei ausstehender Online-Zahlung nicht frei', async () => {
    mockFindByResource.mockResolvedValue({ id: 'pay-1', status: 'pending', payment_status: null, released_to_kitchen: false });

    const result = await orderService.confirmOnlineOrderEmail(token);

    expect(result.awaitingPayment).toBe(true);
    expect(mockMarkEmailConfirmed).toHaveBeenCalledWith('order-1');
    expect(mockSetReleasedToKitchen).not.toHaveBeenCalled();
  });

  it('bleibt gesperrt und wiederholbar, wenn der Zahlungsstatus nicht lesbar ist', async () => {
    mockFindByResource.mockRejectedValueOnce(new Error('connection reset'));

    await expect(orderService.confirmOnlineOrderEmail(token)).rejects.toMatchObject({ statusCode: 503 });
    expect(mockSetReleasedToKitchen).not.toHaveBeenCalled();
    expect(mockMarkEmailConfirmed).not.toHaveBeenCalled();

    await expect(orderService.confirmOnlineOrderEmail(token)).resolves.toMatchObject({ alreadyConfirmed: false });
    expect(mockSetReleasedToKitchen).toHaveBeenCalledWith('order-1', true);
  });

  it('bestätigt stornierte Bestellungen ohne Zahlungsprüfung und ohne Freigabe', async () => {
    mockFindByEmailConfirmToken.mockResolvedValue(
      buildOrder({ source: 'ONLINE', releasedToKitchen: false, status: 'CANCELLED' })
    );

    await expect(orderService.confirmOnlineOrderEmail(token)).resolves.toMatchObject({ status: 'CANCELLED' });
    expect(mockFindByResource).not.toHaveBeenCalled();
    expect(mockSetReleasedToKitchen).not.toHaveBeenCalled();
  });
});
