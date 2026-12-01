import { isPlatformBrowser } from '@angular/common';
import { inject, Injectable, PLATFORM_ID, signal } from '@angular/core';
import { TranslationService } from './translation.service';

export type LengthUnit = 'cm' | 'in';
export type WeightUnit = 'kg' | 'lb';

const CM_PER_INCH = 2.54;
const LB_PER_KG = 2.2046226218;
const SETTINGS_STORAGE_KEY = 'spotsport_angler_settings_v1';

@Injectable({
	providedIn: 'root',
})
export class UnitsService {
	private readonly _platformId = inject(PLATFORM_ID);
	private readonly _isBrowser = isPlatformBrowser(this._platformId);
	private readonly _ts = inject(TranslationService);

	public readonly lengthUnit = signal<LengthUnit>(this._readInitialLengthUnit());
	public readonly weightUnit = signal<WeightUnit>(this._readInitialWeightUnit());

	public setLengthUnit(unit: LengthUnit): void {
		this.lengthUnit.set(unit);
		this._persistUnit('lengthUnit', unit);
	}

	public setWeightUnit(unit: WeightUnit): void {
		this.weightUnit.set(unit);
		this._persistUnit('weightUnit', unit);
	}

	public getLengthUnitLabel(): string {
		if (this.lengthUnit() === 'in') return 'in';
		return this._ts.currentLang() === 'uk' ? 'см' : 'cm';
	}

	public getWeightUnitLabel(): string {
		if (this.weightUnit() === 'lb') return 'lb';
		return this._ts.currentLang() === 'uk' ? 'кг' : 'kg';
	}

	public formatLengthValue(cm: number, decimals = 1): number {
		const num = Number(cm) || 0;
		if (this.lengthUnit() === 'in') {
			return Number((num / CM_PER_INCH).toFixed(decimals));
		}
		return Number(num.toFixed(decimals));
	}

	public formatLength(cm: number, decimals = 1): string {
		const val = this.formatLengthValue(cm, decimals);
		const formatted = Number.isInteger(val) ? String(val) : val.toFixed(decimals).replace(/\.?0+$/, '');
		return `${formatted} ${this.getLengthUnitLabel()}`;
	}

	public formatWeightValue(kg: number, decimals = 2): number {
		const num = Number(kg) || 0;
		if (this.weightUnit() === 'lb') {
			return Number((num * LB_PER_KG).toFixed(decimals));
		}
		return Number(num.toFixed(decimals));
	}

	public formatWeight(kg: number, decimals = 2): string {
		const val = this.formatWeightValue(kg, decimals);
		return `${val.toFixed(decimals)} ${this.getWeightUnitLabel()}`;
	}

	public toBaseCm(input: number): number {
		const num = Number(input) || 0;
		if (this.lengthUnit() === 'in') {
			return Number((num * CM_PER_INCH).toFixed(1));
		}
		return num;
	}

	public toBaseKg(input: number): number {
		const num = Number(input) || 0;
		if (this.weightUnit() === 'lb') {
			return Number((num / LB_PER_KG).toFixed(3));
		}
		return num;
	}

	private _readInitialLengthUnit(): LengthUnit {
		if (!this._isBrowser) return 'cm';
		try {
			const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
			if (!raw) return 'cm';
			const parsed = JSON.parse(raw) as { lengthUnit?: string };
			return parsed.lengthUnit === 'in' ? 'in' : 'cm';
		} catch {
			return 'cm';
		}
	}

	private _readInitialWeightUnit(): WeightUnit {
		if (!this._isBrowser) return 'kg';
		try {
			const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
			if (!raw) return 'kg';
			const parsed = JSON.parse(raw) as { weightUnit?: string };
			return parsed.weightUnit === 'lb' ? 'lb' : 'kg';
		} catch {
			return 'kg';
		}
	}

	private _persistUnit(key: 'lengthUnit' | 'weightUnit', value: LengthUnit | WeightUnit): void {
		if (!this._isBrowser) return;
		try {
			const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
			const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
			parsed[key] = value;
			localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(parsed));
		} catch {
			// Ignore storage quota errors
		}
	}
}
