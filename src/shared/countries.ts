export interface CountryDialInfo {
  code: string;
  name: string;
  dialCode: string; // e.g. "+502"
  minDigits: number;
  maxDigits: number;
  example: string;
}

export const COUNTRY_DIAL_CODES: CountryDialInfo[] = [
  { code: 'GT', name: 'Guatemala', dialCode: '+502', minDigits: 8, maxDigits: 8, example: '55123456' },
  { code: 'US', name: 'Estados Unidos', dialCode: '+1', minDigits: 10, maxDigits: 10, example: '4155550199' },
  { code: 'MX', name: 'México', dialCode: '+52', minDigits: 10, maxDigits: 10, example: '5512345678' },
  { code: 'SV', name: 'El Salvador', dialCode: '+503', minDigits: 8, maxDigits: 8, example: '71234567' },
  { code: 'HN', name: 'Honduras', dialCode: '+504', minDigits: 8, maxDigits: 8, example: '91234567' },
  { code: 'NI', name: 'Nicaragua', dialCode: '+505', minDigits: 8, maxDigits: 8, example: '81234567' },
  { code: 'CR', name: 'Costa Rica', dialCode: '+506', minDigits: 8, maxDigits: 8, example: '81234567' },
  { code: 'PA', name: 'Panamá', dialCode: '+507', minDigits: 7, maxDigits: 8, example: '61234567' },
  { code: 'CO', name: 'Colombia', dialCode: '+57', minDigits: 10, maxDigits: 10, example: '3001234567' },
  { code: 'ES', name: 'España', dialCode: '+34', minDigits: 9, maxDigits: 9, example: '612345678' },
  { code: 'AR', name: 'Argentina', dialCode: '+54', minDigits: 10, maxDigits: 11, example: '1123456789' },
  { code: 'CL', name: 'Chile', dialCode: '+56', minDigits: 9, maxDigits: 9, example: '912345678' },
  { code: 'PE', name: 'Perú', dialCode: '+51', minDigits: 9, maxDigits: 9, example: '912345678' },
  { code: 'BR', name: 'Brasil', dialCode: '+55', minDigits: 10, maxDigits: 11, example: '11912345678' },
  { code: 'CA', name: 'Canadá', dialCode: '+1', minDigits: 10, maxDigits: 10, example: '4165550199' },
  { code: 'GB', name: 'Reino Unido', dialCode: '+44', minDigits: 10, maxDigits: 10, example: '7911123456' },
];

export function normalizeDigits(input: string): string {
  return input.replace(/\D/g, '');
}

export function validateInternationalPhone(
  dialCode: string,
  rawNumber: string,
  lang: 'en' | 'es' = 'en',
): { valid: boolean; e164: string; cleanDigits: string; error?: string } {
  const cleanDigits = normalizeDigits(rawNumber);
  const country = COUNTRY_DIAL_CODES.find((c) => c.dialCode === dialCode);

  if (!dialCode.startsWith('+') || !/^\+[1-9][0-9]{0,3}$/.test(dialCode)) {
    return {
      valid: false,
      e164: '',
      cleanDigits,
      error: lang === 'es' ? 'Código de país inválido.' : 'Invalid country code.',
    };
  }

  if (country) {
    if (cleanDigits.length < country.minDigits || cleanDigits.length > country.maxDigits) {
      return {
        valid: false,
        e164: '',
        cleanDigits,
        error:
          lang === 'es'
            ? `Para ${country.name} (${country.dialCode}) ingresa ${
                country.minDigits === country.maxDigits
                  ? `${country.minDigits} dígitos`
                  : `entre ${country.minDigits} y ${country.maxDigits} dígitos`
              } (ej. ${country.example}).`
            : `For ${country.name} (${country.dialCode}) enter ${
                country.minDigits === country.maxDigits
                  ? `${country.minDigits} digits`
                  : `between ${country.minDigits} and ${country.maxDigits} digits`
              } (e.g. ${country.example}).`,
      };
    }
    if (country.code === 'GT' && !/^[2-7][0-9]{7}$/.test(cleanDigits)) {
      return {
        valid: false,
        e164: '',
        cleanDigits,
        error:
          lang === 'es'
            ? 'Número de Guatemala inválido: debe tener 8 dígitos e iniciar entre 2 y 7.'
            : 'Invalid Guatemala phone number: must be 8 digits starting between 2 and 7.',
      };
    }
  } else if (cleanDigits.length < 6 || cleanDigits.length > 15) {
    return {
      valid: false,
      e164: '',
      cleanDigits,
      error:
        lang === 'es'
          ? 'El número telefónico debe tener entre 6 y 15 dígitos.'
          : 'Phone number must be between 6 and 15 digits.',
    };
  }

  return {
    valid: true,
    e164: `${dialCode}${cleanDigits}`,
    cleanDigits,
  };
}
