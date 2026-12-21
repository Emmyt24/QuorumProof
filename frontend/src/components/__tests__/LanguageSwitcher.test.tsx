import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import '@testing-library/jest-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import { LanguageSwitcher } from '../LanguageSwitcher';

const STORAGE_KEY = 'quorumproof-lang';

function openMenu() {
  fireEvent.click(screen.getByRole('button', { name: 'Language' }));
}

describe('LanguageSwitcher', () => {
  beforeEach(async () => {
    localStorage.clear();
    await act(async () => {
      await i18n.changeLanguage('en');
    });
  });

  afterEach(async () => {
    localStorage.clear();
    await act(async () => {
      await i18n.changeLanguage('en');
    });
  });

  it('updates the document language when a locale is selected', async () => {
    render(<LanguageSwitcher />);
    openMenu();

    fireEvent.click(screen.getByRole('option', { name: /Español/ }).querySelector('button')!);

    await waitFor(() => {
      expect(document.documentElement.getAttribute('lang')).toBe('es');
    });
    expect(i18n.resolvedLanguage).toBe('es');
    expect(localStorage.getItem(STORAGE_KEY)).toBe('es');
  });

  it('shows the newly selected locale on the trigger button', async () => {
    render(<LanguageSwitcher />);
    openMenu();

    fireEvent.click(screen.getByRole('option', { name: /Français/ }).querySelector('button')!);

    await waitFor(() => {
      // The aria-label is translated too, so locate the trigger by its stable attribute.
      const trigger = document.querySelector('button[aria-haspopup="listbox"]');
      expect(trigger).toHaveTextContent('Français');
    });
  });

  it('falls back to the default English label for an unsupported locale', async () => {
    await act(async () => {
      await i18n.changeLanguage('de');
    });

    render(<LanguageSwitcher />);

    expect(screen.getByRole('button', { name: 'Language' })).toHaveTextContent('English');
  });
});
