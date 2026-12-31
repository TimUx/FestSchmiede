import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Typography,
  Grid,
  Box,
  Paper,
  Button,
  Alert,
  CircularProgress,
  Stack,
  TextField,
} from '@mui/material';
import SaveIcon from '@mui/icons-material/Save';
import { StaffLayout } from '@/components/StaffLayout';
import { StaffKioskActions } from '@/components/StaffKioskActions';
import { FoodItemCard } from '@/components/FoodItemCard';
import { PaymentMethodSelector } from '@/components/PaymentMethodSelector';
import { PosPaymentDialog } from '@/components/PosPaymentDialog';
import { useAuth } from '@/contexts/AuthContext';
import { useStaffEvent } from '@/contexts/StaffEventContext';
import { api, formatPrice } from '@/services/api';
import { FoodItem, Order } from '@/types';
import type { PaymentChoiceId, PaymentMethodsResponse } from '@/types/payment';
import { buildPosPaymentSelection, isOnlineChoice } from '@/utils/paymentSelection';
import { touchPrimaryButtonSx } from '@/theme/touch';

export function BestellungPage() {
  const { token } = useAuth();
  const { selectedEventId, selectedEvent, loading: eventsLoading, isCashierOrderable } = useStaffEvent();
  const [items, setItems] = useState<FoodItem[]>([]);
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [itemsLoading, setItemsLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [lastOrderNumber, setLastOrderNumber] = useState<string | null>(null);
  const [customerName, setCustomerName] = useState('');

  const [paymentMethods, setPaymentMethods] = useState<PaymentMethodsResponse | null>(null);
  const [paymentMethodsLoading, setPaymentMethodsLoading] = useState(false);
  const [paymentChoice, setPaymentChoice] = useState<PaymentChoiceId>('cash');
  const [posPaymentOpen, setPosPaymentOpen] = useState(false);
  const [pendingOrder, setPendingOrder] = useState<Order | null>(null);
  const [changeMethodMode, setChangeMethodMode] = useState(false);

  useEffect(() => {
    if (!token || !selectedEventId || !isCashierOrderable(selectedEventId)) {
      setItems([]);
      return;
    }
    setItemsLoading(true);
    api.getFoodItems(token, selectedEventId)
      .then((foodItems) => {
        setItems(foodItems.filter((i) => i.active));
        const initial: Record<string, number> = {};
        foodItems.forEach((i) => { initial[i.id] = 0; });
        setQuantities(initial);
      })
      .catch((err) => setError(err.message))
      .finally(() => setItemsLoading(false));
  }, [token, selectedEventId, isCashierOrderable]);

  // Der Name gehört zum Warenkorb der bisherigen Veranstaltung und darf nicht in die nächste Bestellung geraten.
  useEffect(() => {
    setCustomerName('');
  }, [selectedEventId]);

  const loadPaymentMethods = useCallback(async () => {
    if (paymentMethods !== null || paymentMethodsLoading) return;
    setPaymentMethodsLoading(true);
    try {
      const data = await api.getPaymentMethods();
      setPaymentMethods(data);
    } catch {
      setPaymentMethods({ allowCashOnSite: true, methods: [] });
    } finally {
      setPaymentMethodsLoading(false);
    }
  }, [paymentMethods, paymentMethodsLoading]);

  const { totalCount, totalPrice, selectedItems } = useMemo(() => {
    let count = 0;
    let price = 0;
    const selected: { foodItemId: string; quantity: number }[] = [];
    for (const item of items) {
      const qty = quantities[item.id] || 0;
      if (qty > 0) {
        count += qty;
        price += qty * Number(item.price);
        selected.push({ foodItemId: item.id, quantity: qty });
      }
    }
    return { totalCount: count, totalPrice: price, selectedItems: selected };
  }, [items, quantities]);

  const paymentSelection = useMemo(() => {
    if (!paymentMethods) return buildPosPaymentSelection([], true);
    return buildPosPaymentSelection(paymentMethods.methods, paymentMethods.allowCashOnSite);
  }, [paymentMethods]);

  useEffect(() => {
    setPaymentChoice(paymentSelection.defaultChoice);
  }, [paymentSelection.defaultChoice]);

  useEffect(() => {
    if (totalCount > 0) void loadPaymentMethods();
  }, [totalCount, loadPaymentMethods]);

  const resetOrderForm = () => {
    const reset: Record<string, number> = {};
    items.forEach((i) => { reset[i.id] = 0; });
    setQuantities(reset);
    setCustomerName('');
    setPendingOrder(null);
    setPosPaymentOpen(false);
    setChangeMethodMode(false);
  };

  const handleSubmit = async () => {
    if (!token || !selectedEventId || !isCashierOrderable(selectedEventId) || selectedItems.length === 0) return;
    setSubmitting(true);
    setError('');
    try {
      const effectiveChoice = paymentSelection.showSelection && !changeMethodMode
        ? paymentChoice
        : changeMethodMode
          ? paymentChoice
          : paymentSelection.defaultChoice;

      const order = await api.createCashierOrder(
        token,
        selectedEventId,
        selectedItems,
        isOnlineChoice(effectiveChoice) ? effectiveChoice : undefined,
        customerName.trim() || undefined
      );

      if (order.payment?.required) {
        if (!order.payment.checkoutUrl) {
          setError('Die Online-Zahlung konnte nicht gestartet werden. Bitte erneut versuchen oder Barzahlung wählen.');
          return;
        }
        setPendingOrder(order);
        setPosPaymentOpen(true);
        setChangeMethodMode(false);
        return;
      }

      setLastOrderNumber(order.displayNumber);
      resetOrderForm();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bestellung fehlgeschlagen');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePosComplete = () => {
    if (pendingOrder) setLastOrderNumber(pendingOrder.displayNumber);
    resetOrderForm();
  };

  const handlePosAbort = () => {
    resetOrderForm();
    setError('');
  };

  const handleChangeMethod = () => {
    setPosPaymentOpen(false);
    setChangeMethodMode(true);
  };

  const handleRetryWithNewMethod = async () => {
    if (!token || !pendingOrder) return;
    if (!isOnlineChoice(paymentChoice)) {
      setError('Bitte wählen Sie eine Online-Zahlungsart');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      const payment = await api.createOrderCheckout(pendingOrder.id, paymentChoice);
      setPendingOrder({
        ...pendingOrder,
        payment: { ...payment, required: true },
      });
      setChangeMethodMode(false);
      setPosPaymentOpen(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Zahlung konnte nicht gestartet werden');
    } finally {
      setSubmitting(false);
    }
  };

  if (eventsLoading) {
    return (
      <StaffLayout title="Bestellung" fullWidth>
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 8 }}>
          <CircularProgress />
        </Box>
      </StaffLayout>
    );
  }

  if (lastOrderNumber) {
    return (
      <StaffLayout title="Bestellung" fullWidth>
        <Box
          sx={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            minHeight: '60vh',
            px: 2,
          }}
        >
          <Typography
            variant="overline"
            sx={{
              color: "text.secondary",
              fontSize: '1.1rem'
            }}>
            Abholnummer
          </Typography>
          <Typography
            variant="h1"
            color="primary"
            sx={{
              fontWeight: 900,
              fontSize: { xs: '5rem', sm: '8rem', md: '10rem' },
              my: 2,
              lineHeight: 1
            }}>
            {lastOrderNumber}
          </Typography>
          <Button
            variant="contained"
            onClick={() => setLastOrderNumber(null)}
            sx={{ ...touchPrimaryButtonSx, minHeight: 80, minWidth: 280, fontSize: '1.25rem', mb: 3 }}
          >
            Nächste Bestellung
          </Button>
          <StaffKioskActions />
        </Box>
      </StaffLayout>
    );
  }

  const cashierReady = Boolean(selectedEventId && isCashierOrderable(selectedEventId));

  return (
    <StaffLayout title="Bestellung" fullWidth>
      <Typography
        variant="h4"
        gutterBottom
        sx={{
          fontWeight: 800,
          fontSize: { xs: '1.75rem', sm: '2rem' }
        }}>
        Bestellung vor Ort
      </Typography>
      <Typography
        variant="body1"
        sx={{
          color: "text.secondary",
          mb: 2,
          fontSize: '1.1rem'
        }}>
        Gerichte auswählen und Bestellung speichern. Die Veranstaltung wählen Sie oben im Kopfbereich.
      </Typography>
      {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}

      {selectedEventId && !cashierReady && (
        <Alert severity="warning" sx={{ mb: 2 }}>
          Für die gewählte Veranstaltung ist die Kasse derzeit nicht aktiv (inaktiv, Kasse deaktiviert oder Bestellungen geschlossen).
          Bitte wählen Sie oben eine andere Veranstaltung.
        </Alert>
      )}

      {itemsLoading && (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
          <CircularProgress size={28} />
        </Box>
      )}

      {changeMethodMode && pendingOrder && (
        <Paper sx={{ p: 2, mb: 2, border: 2, borderColor: 'warning.main' }}>
          <Typography variant="h6" gutterBottom sx={{
            fontWeight: 700
          }}>
            Andere Zahlungsart wählen
          </Typography>
          <PaymentMethodSelector
            options={paymentSelection.options}
            value={paymentChoice}
            onChange={setPaymentChoice}
          />
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
            <Button
              variant="contained"
              onClick={() => { void handleRetryWithNewMethod(); }}
              disabled={submitting || !isOnlineChoice(paymentChoice)}
              sx={touchPrimaryButtonSx}
            >
              Mit dieser Zahlungsart fortfahren
            </Button>
            <Button variant="outlined" onClick={() => setChangeMethodMode(false)}>
              Abbrechen
            </Button>
          </Stack>
        </Paper>
      )}

      <Grid container spacing={2} sx={{ mb: { xs: 32, sm: 14 } }}>
        {cashierReady && items.map((item) => (
          <Grid key={item.id} size={{ xs: 12, sm: 6, md: 4 }}>
            <FoodItemCard
              item={item}
              quantity={quantities[item.id] || 0}
              onQuantityChange={(q) => setQuantities((prev) => ({ ...prev, [item.id]: q }))}
              touchMode
            />
          </Grid>
        ))}
      </Grid>

      {!changeMethodMode && paymentSelection.showSelection && totalCount > 0 && (
        paymentMethodsLoading ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 2, mb: 2 }}>
            <CircularProgress size={28} aria-label="Zahlungsarten werden geladen" />
          </Box>
        ) : (
          <PaymentMethodSelector
            options={paymentSelection.options}
            value={paymentChoice}
            onChange={setPaymentChoice}
          />
        )
      )}

      <Paper
        sx={{
          p: 2,
          position: 'fixed',
          bottom: 0,
          left: 0,
          right: 0,
          zIndex: posPaymentOpen ? 1000 : 1100,
          borderRadius: 0,
          borderTop: 2,
          borderColor: 'primary.main',
        }}
        elevation={8}
      >
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={2}
          sx={{
            justifyContent: "space-between",
            alignItems: { xs: 'stretch', sm: 'center' },
            maxWidth: 1200,
            mx: 'auto',
            px: { sm: 2 }
          }}>
          <Box sx={{ textAlign: { xs: 'center', sm: 'left' } }}>
            <Typography variant="h6" sx={{ fontSize: '1.15rem' }}>
              {totalCount} {totalCount === 1 ? 'Gericht' : 'Gerichte'}
            </Typography>
            <Typography variant="h4" color="primary" sx={{
              fontWeight: 800
            }}>
              {formatPrice(totalPrice)}
            </Typography>
          </Box>
          {/* In der fixierten Leiste, damit das Feld nie von ihr verdeckt wird. */}
          <TextField
            label="Name (optional)"
            placeholder="z. B. für den Abholaufruf"
            size="small"
            value={customerName}
            onChange={(e) => setCustomerName(e.target.value)}
            disabled={!cashierReady || posPaymentOpen}
            slotProps={{ htmlInput: { maxLength: 100, autoComplete: 'off' } }}
            sx={{ flex: { sm: 1 }, maxWidth: { sm: 360 } }}
          />
          <Button
            variant="contained"
            onClick={handleSubmit}
            disabled={submitting || !cashierReady || totalCount === 0 || paymentMethodsLoading || posPaymentOpen}
            sx={{
              ...touchPrimaryButtonSx,
              minHeight: 72,
              fontSize: '1.25rem',
              flexDirection: { xs: 'column', sm: 'row' },
              gap: 1,
              minWidth: { sm: 260 },
            }}
          >
            <SaveIcon sx={{ fontSize: 32 }} />
            {submitting ? 'Wird gespeichert…' : 'Bestellung speichern'}
          </Button>
        </Stack>
      </Paper>

      {pendingOrder?.payment && token && (
        <PosPaymentDialog
          open={posPaymentOpen}
          order={pendingOrder}
          payment={pendingOrder.payment}
          eventName={selectedEvent?.name ?? ''}
          paymentMethods={paymentMethods?.methods ?? []}
          paymentLabel={paymentSelection.options.find((o) => o.id === paymentChoice)?.label ?? 'Online bezahlen'}
          token={token}
          onComplete={handlePosComplete}
          onChangeMethod={handleChangeMethod}
          onAbort={handlePosAbort}
        />
      )}
    </StaffLayout>
  );
}
