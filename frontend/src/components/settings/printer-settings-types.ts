import type { PrinterTextSize } from '@print/text-size';

export type HwPrinter = {
  id: string;
  name: string;
  connection_type: 'network' | 'usb' | 'webusb';
  ip_address?: string;
  port?: number;
  cash_drawer_pulse_enabled: number;
  paper_width: string;
  text_size?: PrinterTextSize;
  is_default: number;
  configured_profile_id?: string | null;
  profile_id?: string;
  profile_name?: string;
};
