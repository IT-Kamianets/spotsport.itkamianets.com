import { DecimalPipe, isPlatformBrowser } from '@angular/common';
import { Component, computed, inject, PLATFORM_ID, signal } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import {
	AbstractControl,
	FormControl,
	FormGroup,
	ReactiveFormsModule,
	ValidationErrors,
	Validators,
} from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import {
	Auth,
	EmailAuthProvider,
	reauthenticateWithCredential,
	updatePassword,
} from '@angular/fire/auth';
import { doc, Firestore, getDoc, serverTimestamp, setDoc } from '@angular/fire/firestore';
import { ThemeService } from '@wawjs/ngx-ui';
import { catchError, combineLatest, map, of, switchMap } from 'rxjs';
import { AuthService } from '../../services/auth.service';
import {
	CatchItem,
	formatCatchTime,
	TournamentItem,
	TournamentService,
} from '../../services/tournament.service';
import { AppLang, TranslationService } from '../../services/translation.service';
import { ScrollService } from '../../services/scroll.service';
import { LengthUnit, UnitsService, WeightUnit } from '../../services/units.service';

export type ProfileTab = 'personal' | 'history' | 'settings' | 'auth';
export type AuthSubTab = 'register' | 'login' | 'recovery';
export type HistoryStatusFilter = 'all' | 'completed' | 'active';
export type { LengthUnit, WeightUnit };

export interface AnglerNotificationPrefs {
	catchUpdates: boolean;
	tournamentReminders: boolean;
	refereeAlerts: boolean;
}

export interface AnglerSettings {
	lengthUnit: LengthUnit;
	weightUnit: WeightUnit;
	notifications: AnglerNotificationPrefs;
	autoSync: boolean;
	lastSyncedAt: string | null;
}

export function convertLength(value: number, from: LengthUnit, to: LengthUnit): number {
	if (from === to || isNaN(value)) return value;
	return from === 'cm' ? Number((value / 2.54).toFixed(2)) : Number((value * 2.54).toFixed(1));
}

export function convertWeight(value: number, from: WeightUnit, to: WeightUnit): number {
	if (from === to || isNaN(value)) return value;
	return from === 'kg'
		? Number((value * 2.2046226218).toFixed(2))
		: Number((value / 2.2046226218).toFixed(3));
}

export interface TournamentHistoryEntry {
	tournament: TournamentItem;
	tournamentId: string;
	scoringMetric: 'weight' | 'length';
	statusCategory: 'completed' | 'active';
	userCatches: CatchItem[];
	catchesCount: number;
	totalScore: number;
	bestCatchValue: number;
	bestCatchSpecies: string | null;
	rank: number | null;
	totalParticipants: number;
}

export interface PersonalBestEntry {
	value: number;
	species: string;
	tournamentTitle: string;
	tournamentId: string;
}

export interface AnglerSummaryStats {
	totalTournaments: number;
	podiumFinishes: number;
	totalApprovedCatches: number;
	bestByWeight: PersonalBestEntry | null;
	bestByLength: PersonalBestEntry | null;
}

@Component({
	selector: 'app-profile',
	imports: [DecimalPipe, ReactiveFormsModule, RouterLink],
	templateUrl: './profile.component.html',
})
export class ProfileComponent {
	private readonly _route = inject(ActivatedRoute);
	private readonly _platformId = inject(PLATFORM_ID);
	private readonly _isBrowser = isPlatformBrowser(this._platformId);
	private readonly _themeService = inject(ThemeService);
	private readonly _authService = inject(AuthService);
	private readonly _auth = inject(Auth);
	private readonly _firestore = inject(Firestore);
	private readonly _tournamentService = inject(TournamentService);
	private readonly _scrollService = inject(ScrollService);
	public readonly unitsService = inject(UnitsService);
	public readonly ts = inject(TranslationService);

	protected readonly currentUser = toSignal(this._authService.authState$, { initialValue: null });

	// Units, Notifications & Offline Sync Settings
	private readonly _settingsStorageKey = 'spotsport_angler_settings_v1';
	protected readonly anglerSettings = signal<AnglerSettings>(this._loadLocalSettings());
	protected readonly isOnline = signal<boolean>(this._isBrowser ? navigator.onLine : true);
	protected readonly isSyncingNow = signal<boolean>(false);
	protected readonly settingsFeedback = signal<string | null>(null);

	// Password Change (for email/password users)
	protected readonly isEmailPasswordUser = computed(() => {
		const u = this.currentUser();
		return Boolean(u?.providerData?.some((p) => p.providerId === 'password'));
	});
	protected readonly currentPasswordCtrl = new FormControl('', {
		nonNullable: true,
		validators: [Validators.required],
	});
	protected readonly newPasswordCtrl = new FormControl('', {
		nonNullable: true,
		validators: [Validators.required, Validators.minLength(6)],
	});
	protected readonly confirmNewPasswordCtrl = new FormControl('', {
		nonNullable: true,
		validators: [Validators.required],
	});
	protected readonly changePasswordForm = new FormGroup(
		{
			currentPassword: this.currentPasswordCtrl,
			newPassword: this.newPasswordCtrl,
			confirmPassword: this.confirmNewPasswordCtrl,
		},
		{
			validators: (control: AbstractControl): ValidationErrors | null => {
				const p = control.get('newPassword')?.value;
				const cp = control.get('confirmPassword')?.value;
				return p && cp && p !== cp ? { passwordMismatch: true } : null;
			},
		},
	);
	protected readonly passwordChangeLoading = signal(false);
	protected readonly passwordChangeError = signal<string | null>(null);
	protected readonly passwordChangeSuccess = signal<string | null>(null);
	protected readonly showCurrentPassword = signal(false);
	protected readonly showNewPassword = signal(false);

	// Tournament History state & signals
	protected readonly historyFilter = signal<HistoryStatusFilter>('all');
	protected readonly expandedHistoryTournamentId = signal<string | null>(null);
	protected readonly historyLoading = signal<boolean>(false);

	private readonly _historyEntries$ = toObservable(this.currentUser).pipe(
		switchMap((user) => {
			if (!user) {
				this.historyLoading.set(false);
				return of([] as TournamentHistoryEntry[]);
			}
			this.historyLoading.set(true);
			const cacheKey = `spotsport_angler_history_${user.uid}`;
			return this._tournamentService.getTournaments().pipe(
				switchMap((tournaments) => {
					if (!tournaments || tournaments.length === 0) {
						this.historyLoading.set(false);
						return of(this._readHistoryCache(cacheKey));
					}
					const perTournament$ = tournaments.map((tourn) => {
						const tid = tourn.id || tourn.title;
						return combineLatest([
							this._tournamentService.getParticipants(tid),
							this._tournamentService.getCatches(tid),
						]).pipe(
							map(([participants, catches]) =>
								this._buildHistoryEntry(tourn, tid, participants, catches, user),
							),
							catchError(() => of(null)),
						);
					});
					return combineLatest(perTournament$).pipe(
						map((entries) => {
							const valid = entries
								.filter((e): e is TournamentHistoryEntry => e !== null)
								.sort((a, b) => {
									const da = a.tournament.date ? new Date(a.tournament.date).getTime() : 0;
									const db = b.tournament.date ? new Date(b.tournament.date).getTime() : 0;
									return (isNaN(db) ? 0 : db) - (isNaN(da) ? 0 : da);
								});
							this._writeHistoryCache(cacheKey, valid);
							this.historyLoading.set(false);
							return valid;
						}),
					);
				}),
				catchError(() => {
					this.historyLoading.set(false);
					return of(this._readHistoryCache(cacheKey));
				}),
			);
		}),
	);

	protected readonly tournamentHistory = toSignal(this._historyEntries$, {
		initialValue: [] as TournamentHistoryEntry[],
	});

	protected readonly filteredHistory = computed(() => {
		const filter = this.historyFilter();
		const list = this.tournamentHistory();
		if (filter === 'all') return list;
		return list.filter((entry) => entry.statusCategory === filter);
	});

	protected readonly anglerSummary = computed<AnglerSummaryStats>(() => {
		const history = this.tournamentHistory();
		let podiumFinishes = 0;
		let totalApprovedCatches = 0;
		let bestByWeight: PersonalBestEntry | null = null;
		let bestByLength: PersonalBestEntry | null = null;

		for (const entry of history) {
			if (entry.rank !== null && entry.rank <= 3) {
				podiumFinishes += 1;
			}
			totalApprovedCatches += entry.catchesCount;

			for (const c of entry.userCatches) {
				const w = c.weightKg ? Number(c.weightKg) : 0;
				const l = Number(c.lengthCm) || 0;
				if (w > 0 && (!bestByWeight || w > bestByWeight.value)) {
					bestByWeight = {
						value: w,
						species: c.species,
						tournamentTitle: entry.tournament.title,
						tournamentId: entry.tournamentId,
					};
				}
				if (l > 0 && (!bestByLength || l > bestByLength.value)) {
					bestByLength = {
						value: l,
						species: c.species,
						tournamentTitle: entry.tournament.title,
						tournamentId: entry.tournamentId,
					};
				}
			}
		}

		return {
			totalTournaments: history.length,
			podiumFinishes,
			totalApprovedCatches,
			bestByWeight,
			bestByLength,
		};
	});

	protected readonly activeTab = signal<ProfileTab>('personal');
	protected readonly activeAuthTab = signal<AuthSubTab>('register');

	protected readonly mode = computed(() => this._themeService.mode() ?? 'light');
	protected readonly languageMenuOpen = signal(false);
	protected readonly languages = computed(() => this.ts.availableLanguages);
	protected readonly currentLanguage = computed(() => this.ts.currentLangOption());

	protected readonly toggleIcon = computed(() =>
		this.mode() === 'dark' ? 'light_mode' : 'dark_mode',
	);
	protected readonly toggleLabel = computed(() => {
		return this.mode() === 'dark'
			? this.ts.t('settings.switchToLight')
			: this.ts.t('settings.switchToDark');
	});
	protected readonly languageMenuLabel = computed(() => {
		return this.ts.t('lang.openMenu');
	});
	protected readonly languageCycleLabel = computed(() => {
		return `${this.ts.t('lang.switch')} ${this.getNextLanguage().nativeName}`;
	});

	// Registration form fields
	protected readonly regEmail = new FormControl('', {
		nonNullable: true,
		validators: [Validators.required, Validators.email],
	});
	protected readonly regPassword = new FormControl('', {
		nonNullable: true,
		validators: [Validators.required, Validators.minLength(6)],
	});
	protected readonly regConfirmPassword = new FormControl('', {
		nonNullable: true,
		validators: [Validators.required],
	});
	protected readonly regFullName = new FormControl('', { nonNullable: true });

	protected readonly registerForm = new FormGroup(
		{
			email: this.regEmail,
			password: this.regPassword,
			confirmPassword: this.regConfirmPassword,
			fullName: this.regFullName,
		},
		{
			validators: (control: AbstractControl): ValidationErrors | null => {
				const p = control.get('password')?.value;
				const cp = control.get('confirmPassword')?.value;
				return p && cp && p !== cp ? { passwordMismatch: true } : null;
			},
		},
	);

	// Sign In form fields
	protected readonly loginEmail = new FormControl('', {
		nonNullable: true,
		validators: [Validators.required, Validators.email],
	});
	protected readonly loginPassword = new FormControl('', {
		nonNullable: true,
		validators: [Validators.required, Validators.minLength(6)],
	});

	protected readonly loginForm = new FormGroup({
		email: this.loginEmail,
		password: this.loginPassword,
	});

	// Password Recovery form fields
	protected readonly recoveryEmail = new FormControl('', {
		nonNullable: true,
		validators: [Validators.required, Validators.email],
	});
	protected readonly recoveryForm = new FormGroup({
		email: this.recoveryEmail,
	});

	protected readonly authLoading = signal(false);
	protected readonly googleLoading = signal(false);
	protected readonly authError = signal<string | null>(null);
	protected readonly authSuccess = signal<string | null>(null);
	protected readonly showRegisterPassword = signal(false);
	protected readonly showLoginPassword = signal(false);

	constructor() {
		this._themeService.init();

		if (this._isBrowser) {
			window.addEventListener('online', () => this.isOnline.set(true));
			window.addEventListener('offline', () => this.isOnline.set(false));
		}

		this._authService.authState$.subscribe((user) => {
			if (user) {
				void this._loadFirestoreSettings(user.uid);
			}
		});

		this._route.queryParams.subscribe((params) => {
			const tab = params['tab'];
			if (tab === 'login') {
				this.activeTab.set('auth');
				this.activeAuthTab.set('login');
			} else if (tab === 'register' || tab === 'auth') {
				this.activeTab.set('auth');
				this.activeAuthTab.set('register');
			} else if (tab === 'recovery') {
				this.activeTab.set('auth');
				this.activeAuthTab.set('recovery');
			} else if (tab === 'history' || tab === 'settings' || tab === 'personal') {
				this.activeTab.set(tab);
			}
		});
	}

	protected setTab(tab: ProfileTab): void {
		this.activeTab.set(tab);
		this.authError.set(null);
		this.authSuccess.set(null);
		this._scrollService.scrollToTop();
	}

	protected setAuthTab(tab: AuthSubTab): void {
		this.activeAuthTab.set(tab);
		this.authError.set(null);
		this.authSuccess.set(null);
		this._scrollService.scrollToTop();
	}

	protected toggleMode(): void {
		const nextMode = this.mode() === 'dark' ? 'light' : 'dark';
		this._themeService.setMode(nextMode);
	}

	protected toggleRegisterPasswordVisibility(): void {
		this.showRegisterPassword.update((v) => !v);
	}

	protected toggleLoginPasswordVisibility(): void {
		this.showLoginPassword.update((v) => !v);
	}

	// Register with Email & Password (Syncs with Cloud Firestore)
	protected async onRegisterSubmit(): Promise<void> {
		if (this.registerForm.invalid) {
			this.registerForm.markAllAsTouched();
			return;
		}

		this.authLoading.set(true);
		this.authError.set(null);
		this.authSuccess.set(null);

		const { email, password, fullName } = this.registerForm.getRawValue();

		try {
			await this._authService.registerWithEmail(email, password, { fullName });
			this.authSuccess.set(this.ts.t('msg.registerSuccess'));
			this.registerForm.reset();
		} catch (error: unknown) {
			this.authError.set(this._parseFirebaseError(error));
		} finally {
			this.authLoading.set(false);
		}
	}

	// Sign In with Email & Password
	protected async onLoginSubmit(): Promise<void> {
		if (this.loginForm.invalid) {
			this.loginForm.markAllAsTouched();
			return;
		}

		this.authLoading.set(true);
		this.authError.set(null);
		this.authSuccess.set(null);

		const { email, password } = this.loginForm.getRawValue();

		try {
			await this._authService.signInWithEmail(email, password);
			this.authSuccess.set(this.ts.t('msg.signInSuccess'));
			this.loginForm.reset();
		} catch (error: unknown) {
			this.authError.set(this._parseFirebaseError(error));
		} finally {
			this.authLoading.set(false);
		}
	}

	// Functional Authentication with Google (Syncs with Cloud Firestore)
	protected async onGoogleSignIn(): Promise<void> {
		this.googleLoading.set(true);
		this.authError.set(null);
		this.authSuccess.set(null);

		try {
			await this._authService.loginWithGoogle();
			this.authSuccess.set(this.ts.t('msg.googleSuccess'));
		} catch (error: unknown) {
			this.authError.set(this._parseFirebaseError(error));
		} finally {
			this.googleLoading.set(false);
		}
	}

	// Password Recovery Flow
	protected async onRecoverySubmit(): Promise<void> {
		if (this.recoveryForm.invalid) {
			this.recoveryForm.markAllAsTouched();
			return;
		}

		this.authLoading.set(true);
		this.authError.set(null);
		this.authSuccess.set(null);

		try {
			await this._authService.sendPasswordReset(this.recoveryEmail.value);
			this.authSuccess.set(this.ts.t('msg.recoverySuccess'));
			this.recoveryForm.reset();
		} catch (error: unknown) {
			this.authError.set(this._parseFirebaseError(error));
		} finally {
			this.authLoading.set(false);
		}
	}

	protected async signOut(): Promise<void> {
		await this._authService.signOut();
		this.authSuccess.set(this.ts.t('msg.signOutSuccess'));
	}

	private _parseFirebaseError(error: unknown): string {
		const isUk = this.ts.currentLang() === 'uk';
		if (typeof error === 'object' && error !== null && 'code' in error) {
			const code = (error as { code: string }).code;
			switch (code) {
				case 'auth/email-already-in-use':
					return isUk
						? 'Ця електронна пошта вже зареєстрована. Будь ласка, здійсніть вхід.'
						: 'This email is already registered. Please sign in instead.';
				case 'auth/invalid-email':
					return isUk
						? 'Будь ласка, введіть коректну адресу електронної пошти.'
						: 'Please enter a valid email address.';
				case 'auth/weak-password':
					return isUk
						? 'Занадто слабкий пароль. Використовуйте щонайменше 6 символів.'
						: 'Password is too weak. Please use at least 6 characters.';
				case 'auth/invalid-credential':
				case 'auth/wrong-password':
				case 'auth/user-not-found':
					return isUk
						? 'Невірний email або пароль. Будь ласка, перевірте ваші дані.'
						: 'Invalid email or password. Please verify your credentials.';
				case 'auth/native-unsupported':
					return isUk
						? 'Вхід через зовнішній браузер вимкнено в мобільному додатку для запобігання втрати сесії. Будь ласка, скористайтесь email та паролем.'
						: 'Google Sign-In via external browser is disabled in the Android app to prevent session state loss. Please sign in with email and password.';
				case 'auth/popup-closed-by-user':
				case 'auth/canceled':
				case '12501': // Google Play Services USER_CANCELLED
					return isUk
						? 'Авторизацію Google було скасовано або закрито.'
						: 'Google Sign-In was closed or cancelled.';
				case 'auth/network-request-failed':
					return isUk
						? 'Помилка мережі. Будь ласка, перевірте зʼєднання з Інтернетом.'
						: 'Network error. Please check your internet connection.';
				default:
					if ('message' in error && typeof (error as { message: unknown }).message === 'string') {
						return (error as { message: string }).message;
					}
			}
		}
		return isUk
			? 'Запит на автентифікацію не вдався. Будь ласка, спробуйте знову.'
			: 'Authentication request failed. Please try again.';
	}

	protected nextLanguage(): void {
		const next = this.ts.getNextLanguage();
		this.ts.setLanguage(next.code);
		this.languageMenuOpen.set(false);
	}

	protected toggleLanguageMenu(): void {
		this.languageMenuOpen.update((open) => !open);
	}

	protected setLanguage(language: { code: string }): void {
		const code: AppLang = language.code === 'uk' || language.code === 'ua' ? 'uk' : 'en';
		this.ts.setLanguage(code);
		this.languageMenuOpen.set(false);
	}

	protected getNextLanguage() {
		return this.ts.getNextLanguage();
	}

	protected setHistoryFilter(filter: HistoryStatusFilter): void {
		this.historyFilter.set(filter);
	}

	protected toggleHistoryTournament(tournamentId: string): void {
		this.expandedHistoryTournamentId.update((current) =>
			current === tournamentId ? null : tournamentId,
		);
	}

	protected formatCatchTime(val: unknown): string {
		return formatCatchTime(val);
	}

	private _detectScoringMetric(tourn: TournamentItem): 'weight' | 'length' {
		if (tourn.scoringMode === 'weight') return 'weight';
		if (tourn.scoringMode === 'length') return 'length';
		const text = `${(tourn.rules || '').toLowerCase()} ${(tourn.description || '').toLowerCase()}`;
		if (text.includes('ваг') || text.includes('weight') || text.includes('gram') || text.includes('грам')) {
			return 'weight';
		}
		return 'length';
	}

	private _buildHistoryEntry(
		tourn: TournamentItem,
		tournamentId: string,
		participants: { userId: string; email: string | null }[],
		catches: CatchItem[],
		user: { uid: string; email: string | null },
	): TournamentHistoryEntry | null {
		const approved = catches.filter((c) => c.status === 'approved' || !c.status);
		const seenIds = new Set<string>();
		const uniqueApproved: CatchItem[] = [];
		for (const c of approved) {
			if (c.id) {
				if (seenIds.has(c.id)) continue;
				seenIds.add(c.id);
			}
			uniqueApproved.push(c);
		}

		const userEmailLower = user.email?.toLowerCase() || null;
		const isRegistered = participants.some(
			(p) => p.userId === user.uid || (userEmailLower && p.email?.toLowerCase() === userEmailLower),
		);
		const userCatches = uniqueApproved.filter((c) => c.userId === user.uid);

		if (!isRegistered && userCatches.length === 0) {
			return null;
		}

		const scoringMetric = this._detectScoringMetric(tourn);
		const statusCategory: 'completed' | 'active' =
			tourn.status === 'completed' || tourn.status === 'finished' ? 'completed' : 'active';

		// Compute leaderboard standings using the same sorting logic as tournaments.component.ts
		const map = new Map<
			string,
			{
				userId: string;
				totalLengthCm: number;
				totalWeightKg: number;
				bestLengthCm: number;
				bestWeightKg: number;
			}
		>();

		for (const c of uniqueApproved) {
			const existing = map.get(c.userId);
			const weight = c.weightKg ? Number(c.weightKg) : 0;
			const length = Number(c.lengthCm) || 0;
			if (existing) {
				existing.totalLengthCm += length;
				existing.totalWeightKg += weight;
				if (length > existing.bestLengthCm) existing.bestLengthCm = length;
				if (weight > existing.bestWeightKg) existing.bestWeightKg = weight;
			} else {
				map.set(c.userId, {
					userId: c.userId,
					totalLengthCm: length,
					totalWeightKg: weight,
					bestLengthCm: length,
					bestWeightKg: weight,
				});
			}
		}

		const sorted = Array.from(map.values()).sort((a, b) => {
			if (scoringMetric === 'weight') {
				if (Math.abs(b.totalWeightKg - a.totalWeightKg) > 0.0001) {
					return b.totalWeightKg - a.totalWeightKg;
				}
				if (Math.abs(b.bestWeightKg - a.bestWeightKg) > 0.0001) {
					return b.bestWeightKg - a.bestWeightKg;
				}
				return b.totalLengthCm - a.totalLengthCm;
			}
			if (Math.abs(b.totalLengthCm - a.totalLengthCm) > 0.01) {
				return b.totalLengthCm - a.totalLengthCm;
			}
			if (Math.abs(b.bestLengthCm - a.bestLengthCm) > 0.01) {
				return b.bestLengthCm - a.bestLengthCm;
			}
			return b.totalWeightKg - a.totalWeightKg;
		});

		const userRankIndex = sorted.findIndex((row) => row.userId === user.uid);
		const rank = userRankIndex >= 0 ? userRankIndex + 1 : null;
		const userRow = userRankIndex >= 0 ? sorted[userRankIndex] : null;

		let totalScore = 0;
		let bestCatchValue = 0;
		let bestCatchSpecies: string | null = null;

		if (userRow) {
			totalScore = scoringMetric === 'weight' ? userRow.totalWeightKg : userRow.totalLengthCm;
			bestCatchValue = scoringMetric === 'weight' ? userRow.bestWeightKg : userRow.bestLengthCm;
		}

		for (const c of userCatches) {
			const val = scoringMetric === 'weight' ? (c.weightKg ? Number(c.weightKg) : 0) : (Number(c.lengthCm) || 0);
			if (val > 0 && val >= bestCatchValue) {
				bestCatchSpecies = c.species;
			}
		}

		return {
			tournament: tourn,
			tournamentId,
			scoringMetric,
			statusCategory,
			userCatches,
			catchesCount: userCatches.length,
			totalScore,
			bestCatchValue,
			bestCatchSpecies,
			rank,
			totalParticipants: Math.max(participants.length, sorted.length),
		};
	}

	private _readHistoryCache(key: string): TournamentHistoryEntry[] {
		if (!this._isBrowser) return [];
		try {
			const raw = localStorage.getItem(key);
			if (!raw) return [];
			const parsed = JSON.parse(raw);
			return Array.isArray(parsed) ? (parsed as TournamentHistoryEntry[]) : [];
		} catch {
			return [];
		}
	}

	private _writeHistoryCache(key: string, entries: TournamentHistoryEntry[]): void {
		if (!this._isBrowser) return;
		try {
			localStorage.setItem(key, JSON.stringify(entries));
		} catch {
			// Ignore storage quota errors
		}
	}

	protected setLengthUnit(unit: LengthUnit): void {
		this.unitsService.setLengthUnit(unit);
		this._updateSettings((prev) => ({ ...prev, lengthUnit: unit }));
	}

	protected setWeightUnit(unit: WeightUnit): void {
		this.unitsService.setWeightUnit(unit);
		this._updateSettings((prev) => ({ ...prev, weightUnit: unit }));
	}

	protected toggleNotificationPref(key: keyof AnglerNotificationPrefs): void {
		this._updateSettings((prev) => ({
			...prev,
			notifications: {
				...prev.notifications,
				[key]: !prev.notifications[key],
			},
		}));
	}

	protected toggleAutoSync(): void {
		this._updateSettings((prev) => ({ ...prev, autoSync: !prev.autoSync }));
	}

	protected async syncNow(): Promise<void> {
		this.isSyncingNow.set(true);
		this.settingsFeedback.set(null);
		try {
			const nowIso = new Date().toISOString();
			const updated: AnglerSettings = {
				...this.anglerSettings(),
				lastSyncedAt: nowIso,
			};
			this.anglerSettings.set(updated);
			this._saveLocalSettings(updated);
			const user = this._auth.currentUser;
			if (user) {
				await this._syncSettingsToFirestore(user.uid, updated);
			}
			this.settingsFeedback.set(this.ts.t('settings.syncSuccess'));
		} catch {
			this.settingsFeedback.set(this.ts.t('settings.syncError'));
		} finally {
			this.isSyncingNow.set(false);
		}
	}

	protected async submitChangePassword(): Promise<void> {
		this.passwordChangeError.set(null);
		this.passwordChangeSuccess.set(null);

		if (this.changePasswordForm.invalid) {
			this.changePasswordForm.markAllAsTouched();
			return;
		}

		const user = this._auth.currentUser;
		if (!user || !user.email) {
			this.passwordChangeError.set(this.ts.t('settings.passwordAuthRequired'));
			return;
		}

		this.passwordChangeLoading.set(true);
		try {
			const { currentPassword, newPassword } = this.changePasswordForm.getRawValue();
			const cred = EmailAuthProvider.credential(user.email, currentPassword);
			await reauthenticateWithCredential(user, cred);
			await updatePassword(user, newPassword);
			this.changePasswordForm.reset();
			this.passwordChangeSuccess.set(this.ts.t('settings.passwordChangeSuccess'));
		} catch (err: unknown) {
			const code = (err as { code?: string })?.code ?? '';
			if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
				this.passwordChangeError.set(this.ts.t('settings.passwordWrongCurrent'));
			} else if (code === 'auth/weak-password') {
				this.passwordChangeError.set(this.ts.t('settings.passwordWeak'));
			} else {
				this.passwordChangeError.set(this.ts.t('settings.passwordChangeError'));
			}
		} finally {
			this.passwordChangeLoading.set(false);
		}
	}

	private _updateSettings(updater: (prev: AnglerSettings) => AnglerSettings): void {
		const next = updater(this.anglerSettings());
		this.anglerSettings.set(next);
		this._saveLocalSettings(next);
		const user = this._auth.currentUser;
		if (user && next.autoSync) {
			void this._syncSettingsToFirestore(user.uid, next);
		}
	}

	private _defaultSettings(): AnglerSettings {
		return {
			lengthUnit: 'cm',
			weightUnit: 'kg',
			notifications: {
				catchUpdates: true,
				tournamentReminders: true,
				refereeAlerts: true,
			},
			autoSync: true,
			lastSyncedAt: null,
		};
	}

	private _loadLocalSettings(): AnglerSettings {
		const defaults = this._defaultSettings();
		if (!this._isBrowser) return defaults;
		try {
			const raw = localStorage.getItem(this._settingsStorageKey);
			if (!raw) return defaults;
			const parsed = JSON.parse(raw) as Partial<AnglerSettings>;
			return {
				lengthUnit: parsed.lengthUnit === 'in' ? 'in' : 'cm',
				weightUnit: parsed.weightUnit === 'lb' ? 'lb' : 'kg',
				notifications: {
					catchUpdates: parsed.notifications?.catchUpdates ?? defaults.notifications.catchUpdates,
					tournamentReminders:
						parsed.notifications?.tournamentReminders ?? defaults.notifications.tournamentReminders,
					refereeAlerts: parsed.notifications?.refereeAlerts ?? defaults.notifications.refereeAlerts,
				},
				autoSync: parsed.autoSync ?? defaults.autoSync,
				lastSyncedAt: typeof parsed.lastSyncedAt === 'string' ? parsed.lastSyncedAt : null,
			};
		} catch {
			return defaults;
		}
	}

	private _saveLocalSettings(settings: AnglerSettings): void {
		if (!this._isBrowser) return;
		try {
			localStorage.setItem(this._settingsStorageKey, JSON.stringify(settings));
		} catch {
			// Ignore storage quota errors
		}
	}

	private async _syncSettingsToFirestore(uid: string, settings: AnglerSettings): Promise<void> {
		const userRef = doc(this._firestore, 'users', uid);
		await setDoc(
			userRef,
			{
				preferences: settings,
				updatedAt: serverTimestamp(),
			},
			{ merge: true },
		);
	}

	private async _loadFirestoreSettings(uid: string): Promise<void> {
		try {
			const userRef = doc(this._firestore, 'users', uid);
			const snap = await getDoc(userRef);
			const data = snap.data() as { preferences?: Partial<AnglerSettings> } | undefined;
			if (!data?.preferences) return;
			const prefs = data.preferences;
			const current = this.anglerSettings();
			const merged: AnglerSettings = {
				lengthUnit: prefs.lengthUnit === 'in' ? 'in' : prefs.lengthUnit === 'cm' ? 'cm' : current.lengthUnit,
				weightUnit: prefs.weightUnit === 'lb' ? 'lb' : prefs.weightUnit === 'kg' ? 'kg' : current.weightUnit,
				notifications: {
					catchUpdates: prefs.notifications?.catchUpdates ?? current.notifications.catchUpdates,
					tournamentReminders:
						prefs.notifications?.tournamentReminders ?? current.notifications.tournamentReminders,
					refereeAlerts: prefs.notifications?.refereeAlerts ?? current.notifications.refereeAlerts,
				},
				autoSync: prefs.autoSync ?? current.autoSync,
				lastSyncedAt: typeof prefs.lastSyncedAt === 'string' ? prefs.lastSyncedAt : current.lastSyncedAt,
			};
			this.anglerSettings.set(merged);
			this.unitsService.setLengthUnit(merged.lengthUnit);
			this.unitsService.setWeightUnit(merged.weightUnit);
			this._saveLocalSettings(merged);
		} catch {
			// Offline or permission fallback: keep local settings
		}
	}
}
