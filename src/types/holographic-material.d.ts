declare module 'holographic-material/src/HolographicMaterial' {
  import { ReactNode } from 'react';
  interface HolographicMaterialProps {
    fresnelAmount?: number;
    fresnelOpacity?: number;
    scanlineSize?: number;
    hologramBrightness?: number;
    signalSpeed?: number;
    hologramColor?: string;
    hologramOpacity?: number;
    enableBlinking?: boolean;
    blinkFresnelOnly?: boolean;
    enableAdditive?: boolean;
    side?: 'FrontSide' | 'BackSide' | 'DoubleSide';
  }
  export default function HolographicMaterial(props: HolographicMaterialProps): ReactNode;
}

declare module 'qrcode' {
  const QRCode: {
    toDataURL(text: string, options?: Record<string, unknown>): Promise<string>;
    toString(text: string, options?: Record<string, unknown>): Promise<string>;
    toCanvas(canvas: HTMLCanvasElement, text: string, options?: Record<string, unknown>): Promise<HTMLCanvasElement>;
    toFile(path: string, text: string, options?: Record<string, unknown>): Promise<void>;
  };
  export = QRCode;
}
