import { useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import { Alert, Box, Button, CircularProgress, Paper, Stack, Typography } from '@mui/material';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import { PublicLayout } from '@/components/PublicLayout';
import { api } from '@/services/api';
import type { OrderEmailConfirmation } from '@/types';

/**
 * Bestätigungslink aus der Bestellmail. Die Bestätigung erfolgt bewusst erst per Klick,
 * damit Link-Scanner von Mailprogrammen Bestellungen nicht automatisch bestätigen.
 */
export function OrderConfirmPage() {
  const { token } = useParams<{ token: string }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<OrderEmailConfirmation | null>(null);

  const confirm = async () => {
    if (!token) return;
    setLoading(true);
    setError('');
    try {
      setResult(await api.confirmOrderEmail(token));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bestätigung fehlgeschlagen');
    } finally {
      setLoading(false);
    }
  };

  return (
    <PublicLayout>
      <Paper sx={{ p: 4, maxWidth: 560, mx: 'auto' }}>
        {result ? (
          <Stack spacing={2} sx={{ alignItems: 'center', textAlign: 'center' }}>
            <CheckCircleIcon color="success" sx={{ fontSize: 64 }} />
            <Typography variant="h5" sx={{ fontWeight: 700 }}>
              {result.alreadyConfirmed ? 'Bestellung bereits bestätigt' : 'Vielen Dank – Bestellung bestätigt'}
            </Typography>
            <Typography variant="h6">Abholnummer: {result.displayNumber}</Typography>
            {result.status === 'CANCELLED' ? (
              <Alert severity="warning">Diese Bestellung wurde bereits storniert.</Alert>
            ) : result.awaitingPayment ? (
              <Alert severity="info">
                Ihre Bestellung wird freigegeben, sobald die Online-Zahlung abgeschlossen ist.
              </Alert>
            ) : (
              <Typography sx={{ color: 'text.secondary' }}>
                Ihre Bestellung ist zur Zubereitung freigegeben.
              </Typography>
            )}
            <Button component={Link} to={`/status/${result.lookupToken}`} variant="contained">
              Bestellstatus anzeigen
            </Button>
          </Stack>
        ) : (
          <Stack spacing={2}>
            <Typography variant="h5" sx={{ fontWeight: 700 }}>
              Bestellung bestätigen
            </Typography>
            <Typography>
              Bitte bestätigen Sie, dass Sie diese Bestellung ausgelöst haben. Erst danach wird sie
              zur Zubereitung freigegeben.
            </Typography>
            <Typography variant="body2" sx={{ color: 'text.secondary' }}>
              Falls Sie nichts bestellt haben, können Sie diese Seite einfach schließen.
            </Typography>
            {error && <Alert severity="error">{error}</Alert>}
            <Box>
              <Button
                variant="contained"
                size="large"
                onClick={confirm}
                disabled={loading || !token}
                startIcon={loading ? <CircularProgress size={18} color="inherit" /> : undefined}
              >
                Ja, ich habe bestellt
              </Button>
            </Box>
          </Stack>
        )}
      </Paper>
    </PublicLayout>
  );
}
