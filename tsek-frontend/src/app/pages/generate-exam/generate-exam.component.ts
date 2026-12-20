import { Component, OnInit, OnDestroy, inject, ChangeDetectorRef } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink, Router } from '@angular/router';
import { trigger, transition, style, animate } from '@angular/animations';
import { HttpClient } from '@angular/common/http';
import { environment } from '../../../environments/environment';
import { ScanService } from '../../core/services/scan';
import { driver, Driver } from 'driver.js';
import { Subscription } from 'rxjs';

type QuestionType = 'multipleChoice' | 'identification' | 'enumeration' | 'trueOrFalse';

export interface EnumerationGroup {
  size: number;
  strictOrder: boolean;
}

interface ExamSection {
  label: string;
  key: string;
  enabled: boolean;
  options: number[];
  selected: number;
  pointName: string;
  defaultPoints: number;
  strictOrder?: boolean;
  groups?: EnumerationGroup[];
}

interface PointSection {
  key: string;
  name: string;
  itemRange: string;
  pointsPerItem: number;
}

interface AnswerTabConfig {
  key: QuestionType;
  label: string;
  icon: string;
  itemCount: number;
  pointsPerItem: number;
  options: string[];
}

const DRAFT_STORAGE_KEY = 'tsek_generate_exam_draft';

@Component({
  selector: 'app-generate-exam',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './generate-exam.component.html',
  styleUrl: './generate-exam.component.css',
  animations: [
    trigger('pointRowAnim', [
      transition(':enter', [
        style({ opacity: 0, transform: 'translateY(-10px)', maxHeight: '0px', marginBottom: '0px', padding: '0 20px', overflow: 'hidden' }),
        animate('350ms cubic-bezier(0.4, 0, 0.2, 1)', style({ opacity: 1, transform: 'translateY(0)', maxHeight: '100px', marginBottom: '12px', padding: '16px 20px' }))
      ]),
      transition(':leave', [
        style({ opacity: 1, transform: 'translateY(0)', maxHeight: '100px', overflow: 'hidden' }),
        animate('280ms cubic-bezier(0.4, 0, 0.2, 1)', style({ opacity: 0, transform: 'translateY(-10px)', maxHeight: '0px', marginBottom: '0px', padding: '0 20px' }))
      ])
    ]),
    trigger('fadeSlide', [
      transition(':enter', [
        style({ opacity: 0, transform: 'translateY(12px)' }),
        animate('300ms ease-out', style({ opacity: 1, transform: 'translateY(0)' }))
      ])
    ]),
    trigger('modalFadeAnim', [
      transition(':enter', [
        style({ opacity: 0 }),
        animate('250ms ease-out', style({ opacity: 1 }))
      ]),
      transition(':leave', [
        animate('200ms ease-in', style({ opacity: 0 }))
      ])
    ]),
    trigger('modalScaleAnim', [
      transition(':enter', [
        style({ opacity: 0, transform: 'scale(0.95) translateY(10px)' }),
        animate('350ms cubic-bezier(0.175, 0.885, 0.32, 1.1)', style({ opacity: 1, transform: 'scale(1) translateY(0)' }))
      ]),
      transition(':leave', [
        animate('200ms cubic-bezier(0.4, 0, 0.2, 1)', style({ opacity: 0, transform: 'scale(0.95) translateY(10px)' }))
      ])
    ])
  ]
})
export class GenerateExamComponent implements OnInit, OnDestroy {
  http = inject(HttpClient);
  cdr = inject(ChangeDetectorRef);
  scanService = inject(ScanService);
  router = inject(Router);

  private scanSub: Subscription = new Subscription();

  /* ============================
     STEP MANAGEMENT & MODALS
     ============================ */
  currentStep: 'choose' | 'configure' | 'answerKey' = 'choose';
  savedDraftPreview: { title: string; savedAt: string; step: string; usedMasterKey: boolean } | null = null;
  private scanInitiatedFromChooser = false;

  showModal = false;
  showAnswerSheetPreview = false;
  openPrintPreview() {
    window.print();
  }

  openAnswerSheetPreview(): void {
    this.showAnswerSheetPreview = true;
  }

  closeAnswerSheetPreview(): void {
    this.showAnswerSheetPreview = false;
  }

  isScanningMasterKey = false;
  scanReady = false;
  usedMasterKey = false;
  parsedScanAnswers: any = null;
  scannedPreviewUrl: string | null = null;
  showScanSourceModal = false;
  showWebcamModal = false;
  videoStream: MediaStream | null = null;

  // Dynamic Live Scanner Animation State
  scanElapsedSeconds = 0;
  scanCurrentPhaseIndex = 0;
  private scanTimerInterval: any = null;
  readonly scanPhases = [
    { title: 'Uploading Master Key', desc: 'Pre-processing resolution & alignment markers', icon: 'cloud_upload' },
    { title: 'Locating OMR Grid', desc: 'Detecting bubble matrices & section divisions', icon: 'crop_free' },
    { title: 'Reading Optical Marks', desc: 'Analyzing shaded bubbles across all sections', icon: 'radio_button_checked' },
    { title: 'Transcribing Identifications', desc: 'Digitizing handwritten items & answer texts', icon: 'edit_note' },
    { title: 'Finalizing Answer Key', desc: 'Validating multiple choices & building structure', icon: 'auto_awesome' }
  ];

  startScanTimer() {
    this.stopScanTimer();
    this.scanElapsedSeconds = 0;
    this.scanCurrentPhaseIndex = 0;
    this.scanTimerInterval = setInterval(() => {
      this.scanElapsedSeconds++;
      if (this.scanElapsedSeconds < 4) {
        this.scanCurrentPhaseIndex = 0;
      } else if (this.scanElapsedSeconds < 10) {
        this.scanCurrentPhaseIndex = 1;
      } else if (this.scanElapsedSeconds < 20) {
        this.scanCurrentPhaseIndex = 2;
      } else if (this.scanElapsedSeconds < 30) {
        this.scanCurrentPhaseIndex = 3;
      } else {
        this.scanCurrentPhaseIndex = 4;
      }
      this.cdr.detectChanges();
    }, 1000);
  }

  stopScanTimer() {
    if (this.scanTimerInterval) {
      clearInterval(this.scanTimerInterval);
      this.scanTimerInterval = null;
    }
  }

  modalTitle = '';
  modalMessage = '';
  modalType: 'success' | 'error' | 'loading' = 'success';
  showGeneratePdf = false;
  showTourSkipModal = false;
  private activeTour: Driver | null = null;
  private completingTour = false;

  // Auto-Save Draft State
  hasDraft = false;
  hasRestoredDraft = false;
  isDraftSaving = false;
  draftStatusText = '';
  lastDraftSavedAt: Date | null = null;
  private draftSaveTimeout: any = null;

  // Single-Click vs Double-Click Bubble State
  private bubbleClickTimer: any = null;
  private pendingBubbleClick: { itemNum: number; option: string } | null = null;

  closeModal() {
    this.showModal = false;
    this.stopScanTimer();
    if (this.scannedPreviewUrl) {
      URL.revokeObjectURL(this.scannedPreviewUrl);
      this.scannedPreviewUrl = null;
    }
    if (this.modalType === 'success' && this.modalMessage.includes('finalized')) {
      // Clear auto-saved draft since exam has been finalized
      this.clearDraftStorage();
      this.hasDraft = false;
      this.hasRestoredDraft = false;
      this.lastDraftSavedAt = null;
      this.draftStatusText = '';

      // Full reset of the form and state
      this.currentStep = 'choose';
      this.savedDraftPreview = null;
      this.examTitle = '';
      this.paperSize = 'A4';
      this.examDate = new Date().toISOString().substring(0, 10);
      this.numberOfChoices = 4;
      this.selectedClassIds = this.classes.length > 0 ? [this.classes[0].id] : [];

      this.sections = [
        { label: 'MULTIPLE CHOICE ITEMS', key: 'multipleChoice', enabled: true, options: [20, 30, 50, 100], selected: 30, pointName: 'Multiple Choice', defaultPoints: 1.0 },
        { label: 'IDENTIFICATION ITEMS', key: 'identification', enabled: true, options: [10, 15, 20], selected: 10, pointName: 'Identification', defaultPoints: 2.0 },
        { label: 'ENUMERATION ITEMS', key: 'enumeration', enabled: false, options: [5, 10, 15, 20], selected: 5, pointName: 'Enumeration', defaultPoints: 1.0, strictOrder: false, groups: [{ size: 5, strictOrder: false }] },
        { label: 'TRUE OR FALSE ITEMS', key: 'trueOrFalse', enabled: false, options: [5, 10, 15, 20], selected: 5, pointName: 'True or False', defaultPoints: 1.0 }
      ];

      this.savedPoints = {
        multipleChoice: 1.0,
        identification: 2.0,
        enumeration: 1.0,
        trueOrFalse: 1.0
      };

      // Wipe previous answers so the next exam starts fresh
      this.answers = {};
      this.textAnswers = {};
      this.answerTabs = [];
      this.usedMasterKey = false;
      this.cdr.detectChanges();
      this.router.navigate(['/exams']);
    }
  }

  /* ============================
     STEP 1 — Configuration
     ============================ */
  examTitle = '';
  paperSize = 'A4';
  examDate = new Date().toISOString().substring(0, 10);
  numberOfChoices = 4;
  isLoading = true;
  selectedClassIds: number[] = [];
  classes: any[] = [];
  
  // Validation errors
  formErrors: { title?: string; class?: string; date?: string } = {};

  sections: ExamSection[] = [
    { label: 'MULTIPLE CHOICE ITEMS', key: 'multipleChoice', enabled: true, options: [20, 30, 50, 100], selected: 30, pointName: 'Multiple Choice', defaultPoints: 1.0 },
    { label: 'IDENTIFICATION ITEMS', key: 'identification', enabled: true, options: [10, 15, 20], selected: 10, pointName: 'Identification', defaultPoints: 2.0 },
    { label: 'ENUMERATION ITEMS', key: 'enumeration', enabled: false, options: [5, 10, 15, 20], selected: 5, pointName: 'Enumeration', defaultPoints: 1.0, strictOrder: false, groups: [{ size: 5, strictOrder: false }] },
    { label: 'TRUE OR FALSE ITEMS', key: 'trueOrFalse', enabled: false, options: [5, 10, 15, 20], selected: 5, pointName: 'True or False', defaultPoints: 1.0 }
  ];

  private savedPoints: Record<string, number> = {
    multipleChoice: 1.0,
    identification: 2.0,
    enumeration: 1.0,
    trueOrFalse: 1.0
  };

  ngOnInit() {
    this.isLoading = true;
    this.http.get<any[]>(`${environment.apiUrl}/api/classes`).subscribe({
      next: data => {
        this.classes = data;
        if (this.classes.length > 0 && this.selectedClassIds.length === 0) {
          this.selectedClassIds = [this.classes[0].id];
        }
        this.isLoading = false;
        this.cdr.detectChanges();
        // Try loading an imported exam draft (if user clicked Edit as New)
        const importedLoaded = this.loadImportedDraft();
        if (!importedLoaded) {
          this.checkSavedDraftPreview();
        }
        
        // Trigger the tour check if already on configure
        setTimeout(() => this.checkAndRunTour(), 400);
      },
      error: (err) => {
        console.error('Failed to load classes', err);
        this.isLoading = false;
        const importedLoaded = this.loadImportedDraft();
        if (!importedLoaded) {
          this.checkSavedDraftPreview();
        }
      }
    });

    // Subscribe to global scan state
    this.scanSub.add(this.scanService.isScanningMasterKey.subscribe(val => {
      this.isScanningMasterKey = val;
      this.cdr.detectChanges();
    }));

    this.scanSub.add(this.scanService.scanStatusMessage.subscribe(msg => {
      if (this.isScanningMasterKey && msg) {
        this.modalMessage = msg;
        if (msg.includes('retrying') || msg.includes('Switching') || msg.includes('backup') || msg.includes('demand')) {
          this.scanPhases[this.scanCurrentPhaseIndex].desc = msg;
        }
        this.cdr.detectChanges();
      }
    }));

    this.scanSub.add(this.scanService.scanReady.subscribe(val => {
      this.scanReady = val;
      if (val) {
        this.parsedScanAnswers = this.scanService.parsedScanAnswers.value;
        if (this.showModal && this.modalType === 'loading') {
          this.applyScannedAnswers();
        }
        this.cdr.detectChanges();
      }
    }));

    this.scanSub.add(this.scanService.scanError.subscribe(err => {
      if (err && this.showModal && this.modalType === 'loading') {
        this.stopScanTimer();
        this.modalTitle = 'Scan Failed';
        this.modalMessage = err;
        this.modalType = 'error';
        this.showGeneratePdf = false;
        this.cdr.detectChanges();
      }
    }));

    // Listen for requests from the global floating widget
    this.scanSub.add(this.scanService.requestOpenScanModal.subscribe(() => {
      this.reopenScanModal();
    }));

    this.scanSub.add(this.scanService.requestPopulateAnswers.subscribe(() => {
      this.applyScannedAnswers();
    }));

    if (this.scanService.isScanningMasterKey.value) {
      this.startScanTimer();
    }

    // Restore config if active scan
    if (this.scanService.isScanningMasterKey.value || this.scanService.scanReady.value) {
      if (this.scanService.examConfigCache) {
        const cache = this.scanService.examConfigCache;
        this.examTitle = cache.examTitle;
        this.paperSize = cache.paperSize;
        this.examDate = cache.examDate;
        this.numberOfChoices = cache.numberOfChoices;
        this.selectedClassIds = cache.selectedClassIds;
        this.sections = cache.sections;
        this.savedPoints = cache.savedPoints;
      }
    }

    // If we land here and scan is already ready from a global click:
    if (this.scanService.scanReady.value) {
       this.parsedScanAnswers = this.scanService.parsedScanAnswers.value;
       this.applyScannedAnswers();
    }
    
    // If we land here and scan failed from a global click:
    if (this.scanService.scanError.value && this.scanService.showGlobalWidget.value && (this.currentStep === 'configure' || this.currentStep === 'choose')) {
       this.modalTitle = 'Scan Failed';
       this.modalMessage = this.scanService.scanError.value;
       this.modalType = 'error';
       this.showGeneratePdf = false;
       this.showModal = true;
       this.scanService.showGlobalWidget.next(false);
    }
  }

  /* ============================
     STEP 0 — Mode Selection
     ============================ */
  chooseManualCreation(): void {
    this.usedMasterKey = false;
    this.scanInitiatedFromChooser = false;
    this.formErrors = {};
    this.currentStep = 'configure';
    this.cdr.detectChanges();
    setTimeout(() => this.checkAndRunTour(), 300);
  }

  chooseMasterKeyScan(): void {
    this.scanInitiatedFromChooser = true;
    if (this.isScanningMasterKey) {
      this.reopenScanModal();
    } else if (this.scanReady) {
      this.applyScannedAnswers();
    } else {
      this.openMasterKeySourceModal();
    }
  }

  goBackToChooser(): void {
    this.formErrors = {};
    this.currentStep = 'choose';
    this.checkSavedDraftPreview();
    this.cdr.detectChanges();
  }

  checkSavedDraftPreview(): void {
    try {
      const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
      if (!raw) {
        this.savedDraftPreview = null;
        return;
      }
      const draft = JSON.parse(raw);
      if (!draft || draft.currentStep === 'choose') {
        this.savedDraftPreview = null;
        return;
      }
      const savedAt = draft.timestamp
        ? new Date(draft.timestamp).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
        : 'Recently';
      this.savedDraftPreview = {
        title: (draft.examTitle && draft.examTitle.trim()) ? draft.examTitle.trim() : 'Untitled Exam Draft',
        savedAt,
        step: draft.currentStep === 'answerKey' ? 'Answer Key' : 'Configuration',
        usedMasterKey: !!draft.usedMasterKey
      };
    } catch {
      this.savedDraftPreview = null;
    }
  }

  resumeSavedDraft(): void {
    const loaded = this.loadAutoSavedDraft();
    if (loaded) {
      this.savedDraftPreview = null;
    }
  }

  discardSavedDraftFromChooser(): void {
    this.discardDraft();
  }

  ngOnDestroy() {
    this.stopScanTimer();
    if (this.scannedPreviewUrl) {
      URL.revokeObjectURL(this.scannedPreviewUrl);
      this.scannedPreviewUrl = null;
    }
    if (this.videoStream) {
      this.videoStream.getTracks().forEach(track => track.stop());
      this.videoStream = null;
    }
    this.scanSub.unsubscribe();
    this.cancelPendingBubbleClick();
    if (this.draftSaveTimeout) {
      clearTimeout(this.draftSaveTimeout);
      this.draftSaveTimeout = null;
      this.executeSaveDraft();
    }
    // If scanning is still ongoing when leaving this page, show the global widget
    if (this.scanService.isScanningMasterKey.value || this.scanService.scanReady.value) {
      this.scanService.showGlobalWidget.next(true);
    }
  }

  checkAndRunTour() {
    const tourState = localStorage.getItem('tourState');
    if (tourState === 'generate' && this.currentStep === 'configure') {
      const driverObj = driver({
        showProgress: true,
        popoverClass: 'tsek-tour-popover',
        showButtons: ['previous', 'next', 'close'],
        onPopoverRender: (popover) => {
          popover.closeButton.textContent = 'Skip tutorial';
        },
        steps: [
          {
            element: 'input[placeholder="e.g., Quiz #1 Physics 101"]',
            popover: {
              title: 'Exam Configuration 📝',
              description: 'Give your exam a title, assign it to classes, and select the exam date and deadline.',
              side: "bottom",
              align: 'start'
            }
          },
          {
            element: '.left-column .card:nth-of-type(2)',
            popover: {
              title: 'Structure Setup ⚙️',
              description: 'Toggle Multiple Choice, Identification, Enumeration, and True or False. Set how many items per section.',
              side: "top",
              align: 'start'
            }
          },
          {
            element: '.right-column',
            popover: {
              title: 'Points & Grading Setup ⚖️',
              description: 'Assign points per item for each question type. See the total possible score calculate in real-time!',
              side: "left",
              align: 'start'
            }
          },
          {
            element: '.btn-outline.generate-btn',
            popover: {
              title: 'Preview Printout 📄',
              description: 'Click here to view a mockup of the printable OMR sheet. Verify your layout before proceeding!',
              side: "top",
              align: 'center'
            }
          },
          {
            element: '.btn-primary.generate-btn',
            popover: {
              title: 'Proceed to Answer Key ➡️',
              description: 'Once configured, click here to fill out the correct answers for the exam!',
              side: "top",
              align: 'center',
              doneBtnText: 'Finish Tour 🎉'
            }
          }
        ],
        onDestroyStarted: () => {
          if (this.completingTour) {
            driverObj.destroy();
            return;
          }
          this.activeTour = driverObj;
          this.showTourSkipModal = true;
        }
      });
      this.activeTour = driverObj;
      driverObj.drive();
    }
  }

  continueTour(): void {
    this.showTourSkipModal = false;
    this.activeTour?.drive();
  }

  skipTour(): void {
    this.completingTour = true;
    this.completeOnboarding();
    this.showTourSkipModal = false;
    this.activeTour?.setConfig({ onDestroyStarted: () => undefined });
    this.activeTour?.destroy();
    this.activeTour = null;
    this.completingTour = false;
  }

  private completeOnboarding() {
    localStorage.setItem('hasSeenDashboardTour', 'true');
    localStorage.removeItem('tourState');
  }

  toggleAssignClass(classId: number) {
    const index = this.selectedClassIds.indexOf(classId);
    if (index > -1) {
      this.selectedClassIds.splice(index, 1);
    } else {
      this.selectedClassIds.push(classId);
    }
    this.onConfigChange();
  }

  get draftSavedTimeFormatted(): string {
    if (!this.lastDraftSavedAt) return '';
    return this.lastDraftSavedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  onConfigChange(): void {
    this.autoSaveDraft();
  }

  autoSaveDraft(immediate: boolean = false): void {
    if (this.currentStep === 'choose') {
      return;
    }
    if (immediate) {
      if (this.draftSaveTimeout) {
        clearTimeout(this.draftSaveTimeout);
        this.draftSaveTimeout = null;
      }
      this.executeSaveDraft();
      return;
    }

    this.isDraftSaving = true;
    this.draftStatusText = 'Saving draft...';
    if (this.draftSaveTimeout) {
      clearTimeout(this.draftSaveTimeout);
    }
    this.draftSaveTimeout = setTimeout(() => {
      this.executeSaveDraft();
      this.draftSaveTimeout = null;
    }, 400);
  }

  private executeSaveDraft(): void {
    if (this.currentStep === 'choose') {
      return;
    }
    try {
      // Serialize answers sets to arrays
      const serializedAnswers: Record<string, Record<number, string[]>> = {};
      for (const secKey of Object.keys(this.answers || {})) {
        serializedAnswers[secKey] = {};
        for (const itemNumStr of Object.keys(this.answers[secKey] || {})) {
          const num = Number(itemNumStr);
          serializedAnswers[secKey][num] = Array.from(this.answers[secKey][num] || []);
        }
      }

      const draftData = {
        version: 1,
        timestamp: Date.now(),
        currentStep: this.currentStep,
        activeAnswerTab: this.activeAnswerTab,
        usedMasterKey: this.usedMasterKey,
        examTitle: this.examTitle,
        paperSize: this.paperSize,
        examDate: this.examDate,
        numberOfChoices: Number(this.numberOfChoices),
        selectedClassIds: this.selectedClassIds,
        sections: this.sections,
        savedPoints: this.savedPoints,
        answers: serializedAnswers,
        textAnswers: this.textAnswers
      };

      localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draftData));
      this.lastDraftSavedAt = new Date();
      this.isDraftSaving = false;
      this.hasDraft = true;
      this.draftStatusText = `Saved ${this.draftSavedTimeFormatted}`;
      this.cdr.detectChanges();
    } catch (err) {
      console.error('Failed to save draft to localStorage', err);
      this.isDraftSaving = false;
    }
  }

  loadAutoSavedDraft(): boolean {
    try {
      const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
      if (!raw) return false;
      const draft = JSON.parse(raw);
      if (!draft) return false;

      if (draft.usedMasterKey !== undefined) this.usedMasterKey = !!draft.usedMasterKey;
      if (draft.examTitle !== undefined) this.examTitle = draft.examTitle;
      if (draft.paperSize) this.paperSize = draft.paperSize;
      if (draft.examDate) this.examDate = draft.examDate;
      if (draft.numberOfChoices) this.numberOfChoices = draft.numberOfChoices;
      if (Array.isArray(draft.selectedClassIds) && draft.selectedClassIds.length > 0) {
        this.selectedClassIds = draft.selectedClassIds;
      }

      if (Array.isArray(draft.sections) && draft.sections.length > 0) {
        this.sections = draft.sections;
      }

      if (draft.savedPoints) {
        this.savedPoints = draft.savedPoints;
      }

      if (draft.textAnswers) {
        this.textAnswers = draft.textAnswers;
      }

      this.answers = {};
      if (draft.answers) {
        for (const secKey of Object.keys(draft.answers)) {
          this.answers[secKey] = {};
          for (const itemNumStr of Object.keys(draft.answers[secKey])) {
            const num = Number(itemNumStr);
            const arr = draft.answers[secKey][num];
            this.answers[secKey][num] = new Set<string>(Array.isArray(arr) ? arr.map(String) : []);
          }
        }
      }

      if (draft.currentStep === 'answerKey') {
        this.answerTabs = this.sections
          .filter(s => s.enabled)
          .map(s => ({
            key: s.key as QuestionType,
            label: s.pointName,
            icon: this.tabIconMap[s.key] || 'quiz',
            itemCount: s.selected,
            pointsPerItem: this.savedPoints[s.key] ?? s.defaultPoints,
            options: this.getOptionsForKey(s.key)
          }));

        for (const tab of this.answerTabs) {
          if (!this.answers[tab.key]) this.answers[tab.key] = {};
          if (!this.textAnswers[tab.key]) this.textAnswers[tab.key] = {};
          for (let i = 1; i <= tab.itemCount; i++) {
            if (!this.answers[tab.key][i]) this.answers[tab.key][i] = new Set<string>();
            if (this.textAnswers[tab.key][i] === undefined) this.textAnswers[tab.key][i] = '';
          }
        }

        this.currentStep = 'answerKey';
        if (draft.activeAnswerTab && this.answerTabs.some(t => t.key === draft.activeAnswerTab)) {
          this.activeAnswerTab = draft.activeAnswerTab;
        } else {
          this.activeAnswerTab = this.answerTabs[0]?.key ?? 'multipleChoice';
        }
      } else {
        this.currentStep = 'configure';
      }

      if (draft.timestamp) {
        this.lastDraftSavedAt = new Date(draft.timestamp);
        this.draftStatusText = `Saved ${this.draftSavedTimeFormatted}`;
      }
      this.hasDraft = true;
      this.hasRestoredDraft = true;
      this.cdr.detectChanges();
      return true;
    } catch (err) {
      console.error('Failed to load auto-saved draft', err);
      return false;
    }
  }

  dismissDraftBanner(): void {
    this.hasRestoredDraft = false;
  }

  discardDraft(): void {
    this.clearDraftStorage();
    this.hasDraft = false;
    this.hasRestoredDraft = false;
    this.savedDraftPreview = null;
    this.lastDraftSavedAt = null;
    this.draftStatusText = '';

    // Full reset of the form and state
    this.currentStep = 'choose';
    this.usedMasterKey = false;
    this.examTitle = '';
    this.paperSize = 'A4';
    this.examDate = new Date().toISOString().substring(0, 10);
    this.numberOfChoices = 4;
    this.selectedClassIds = this.classes.length > 0 ? [this.classes[0].id] : [];

    this.sections = [
      { label: 'MULTIPLE CHOICE ITEMS', key: 'multipleChoice', enabled: true, options: [20, 30, 50, 100], selected: 30, pointName: 'Multiple Choice', defaultPoints: 1.0 },
      { label: 'IDENTIFICATION ITEMS', key: 'identification', enabled: true, options: [10, 15, 20], selected: 10, pointName: 'Identification', defaultPoints: 2.0 },
      { label: 'ENUMERATION ITEMS', key: 'enumeration', enabled: false, options: [5, 10, 15, 20], selected: 5, pointName: 'Enumeration', defaultPoints: 1.0, strictOrder: false, groups: [{ size: 5, strictOrder: false }] },
      { label: 'TRUE OR FALSE ITEMS', key: 'trueOrFalse', enabled: false, options: [5, 10, 15, 20], selected: 5, pointName: 'True or False', defaultPoints: 1.0 }
    ];

    this.savedPoints = {
      multipleChoice: 1.0,
      identification: 2.0,
      enumeration: 1.0,
      trueOrFalse: 1.0
    };

    this.answers = {};
    this.textAnswers = {};
    this.answerTabs = [];
    this.formErrors = {};
    this.cdr.detectChanges();
  }

  clearDraftStorage(): void {
    localStorage.removeItem(DRAFT_STORAGE_KEY);
  }

  /** Load an imported exam draft saved in localStorage by the exams page */
  loadImportedDraft(): boolean {
    try {
      const raw = localStorage.getItem('importedExamDraft');
      if (!raw) return false;
      const draft = JSON.parse(raw);

      // Apply basic fields
      this.examTitle = draft.examTitle || this.examTitle;

      // Map config -> sections
      if (Array.isArray(draft.config)) {
        this.sections = draft.config.map((c: any) => ({
          label: c.label || c.key,
          key: c.key,
          enabled: !!c.enabled,
          options: c.options || (c.key === 'multipleChoice' ? [20,30,50,100] : [5,10,15]),
          selected: c.selected || 0,
          pointName: c.pointName || c.label || c.key,
          defaultPoints: c.defaultPoints ?? 1,
          strictOrder: c.key === 'enumeration' ? (c.strictOrder ?? false) : undefined,
          groups: c.key === 'enumeration' ? (c.groups || [{ size: c.selected || 5, strictOrder: false }]) : undefined
        }));

        // Restore saved points and config specifics
        this.savedPoints = {};
        this.sections.forEach(s => {
          this.savedPoints[s.key] = s.defaultPoints;
          if (s.key === 'multipleChoice') {
            const mcDraft = draft.config.find((c: any) => c.key === 'multipleChoice');
            if (mcDraft && mcDraft.numberOfChoices) {
              this.numberOfChoices = mcDraft.numberOfChoices;
            }
          }
        });
      }

      // Restore answer key into internal structures
      if (draft.answerKey) {
        // Build answerTabs like proceedToAnswerKey
        this.answerTabs = (this.sections.filter(s => s.enabled)).map(s => ({
          key: s.key as any,
          label: s.pointName,
          icon: this.tabIconMap[s.key] || 'quiz',
          itemCount: s.selected,
          pointsPerItem: this.savedPoints[s.key] ?? s.defaultPoints,
          options: this.getOptionsForKey(s.key)
        }));

        // Initialize answers/textAnswers
        this.answers = {};
        this.textAnswers = {};
        for (const tab of this.answerTabs) {
          this.answers[tab.key] = {} as any;
          this.textAnswers[tab.key] = {} as any;
          for (let i = 1; i <= tab.itemCount; i++) {
            this.answers[tab.key][i] = new Set<string>();
            this.textAnswers[tab.key][i] = '';
          }
        }

        // Fill from draft.answerKey
        const ak = draft.answerKey;
        for (const key of Object.keys(ak || {})) {
          const sectionKey = key as any;
          const items = ak[key];
          if (items) {
            for (const idxStr of Object.keys(items)) {
              const idx = parseInt(idxStr, 10);
              const val = items[idxStr];
              if (Array.isArray(val)) {
                // multiple choice stored as array
                this.answers[sectionKey][idx] = new Set(val.map(String));
              } else if (typeof val === 'string') {
                this.textAnswers[sectionKey][idx] = val;
                this.answers[sectionKey][idx].clear();
                if (val.trim()) this.answers[sectionKey][idx].add('answered');
              }
            }
          }
        }

        // Keep the configuration visible so the exam title can be edited first.
        this.currentStep = 'configure';
        this.activeAnswerTab = this.answerTabs[0]?.key ?? 'multipleChoice';
      }

      // Remove the imported draft to avoid accidental reuse
      localStorage.removeItem('importedExamDraft');
      this.autoSaveDraft(true);
      this.cdr.detectChanges();
      return true;
    } catch (e) {
      console.error('Failed to load imported exam draft', e);
      return false;
    }
  }

  get pointSections(): PointSection[] {
    const enabled = this.sections.filter(s => s.enabled);
    let start = 1;
    return enabled.map(section => {
      const range = `ITEMS ${start} - ${start + section.selected - 1}`;
      start += section.selected;
      return {
        key: section.key,
        name: section.pointName,
        itemRange: range,
        pointsPerItem: this.savedPoints[section.key] ?? section.defaultPoints
      };
    });
  }

  get totalPossibleScore(): number {
    return this.pointSections.reduce((total, pt) => {
      const section = this.sections.find(s => s.key === pt.key);
      return total + (section ? section.selected * pt.pointsPerItem : 0);
    }, 0);
  }

  get enabledSections(): ExamSection[] {
    return this.sections.filter(s => s.enabled);
  }

  resetMasterKeyStructure(): void {
    this.usedMasterKey = false;
    this.parsedScanAnswers = null;
    this.onConfigChange();
    this.cdr.detectChanges();
  }

  onTabPointsChange(tab: AnswerTabConfig): void {
    this.savedPoints[tab.key] = tab.pointsPerItem;
    const section = this.sections.find(s => s.key === tab.key);
    if (section) {
      section.defaultPoints = tab.pointsPerItem;
    }
    this.autoSaveDraft(true);
    this.cdr.detectChanges();
  }

  toggleSection(section: ExamSection) {
    section.enabled = !section.enabled;
    this.onConfigChange();
  }

  toggleStrictOrder(section: ExamSection) {
    if (section.enabled) {
      section.strictOrder = !section.strictOrder;
      this.onConfigChange();
    }
  }

  selectOption(section: ExamSection, option: number) {
    if (section.enabled) {
      section.selected = option;
      if (section.key === 'enumeration') {
        section.groups = [{ size: option, strictOrder: false }];
      }
      this.onConfigChange();
    }
  }

  toggleSubgroupStrictOrder(group: EnumerationGroup) {
    group.strictOrder = !group.strictOrder;
    this.onConfigChange();
  }

  adjustGroupSize(index: number, change: number) {
    const section = this.sections.find(s => s.key === 'enumeration');
    if (!section || !section.groups || section.groups.length === 0) return;

    const group = section.groups[index];
    const newSize = group.size + change;

    // Check bounds: size must be at least 1 and cannot exceed total selected
    if (newSize < 1 || newSize > section.selected) return;

    // Find another group to adjust in the opposite direction
    // We prefer the next group, or the previous if next doesn't exist
    let targetIndex = index + 1;
    if (targetIndex >= section.groups.length) {
      targetIndex = index - 1;
    }

    if (targetIndex >= 0 && targetIndex < section.groups.length) {
      const targetGroup = section.groups[targetIndex];
      const newTargetSize = targetGroup.size - change;

      // Ensure target group size doesn't drop below 1
      if (newTargetSize >= 1) {
        group.size = newSize;
        targetGroup.size = newTargetSize;
        this.onConfigChange();
      }
    } else {
      // Only one group exists, so size change must be locked to total selected
      group.size = section.selected;
      this.onConfigChange();
    }
  }

  addEnumerationGroup() {
    const section = this.sections.find(s => s.key === 'enumeration');
    if (!section || !section.groups) return;

    // Find the largest group to split
    let largestGroupIndex = 0;
    let largestSize = 0;
    section.groups.forEach((g, idx) => {
      if (g.size > largestSize) {
        largestSize = g.size;
        largestGroupIndex = idx;
      }
    });

    // We can only split if the largest group has size >= 2
    if (largestSize >= 2) {
      const largestGroup = section.groups[largestGroupIndex];
      const half = Math.floor(largestGroup.size / 2);
      const remainder = largestGroup.size - half;

      largestGroup.size = remainder;
      // Insert new group right after the split group
      section.groups.splice(largestGroupIndex + 1, 0, {
        size: half,
        strictOrder: false
      });
      this.onConfigChange();
    }
  }

  removeEnumerationGroup(index: number) {
    const section = this.sections.find(s => s.key === 'enumeration');
    if (!section || !section.groups || section.groups.length <= 1) return;

    const removedGroup = section.groups[index];
    section.groups.splice(index, 1);

    // Merge the deleted size back into the neighboring group
    const mergeIndex = index > 0 ? index - 1 : 0;
    section.groups[mergeIndex].size += removedGroup.size;
    this.onConfigChange();
  }

  getGroupRangeText(index: number): string {
    const section = this.sections.find(s => s.key === 'enumeration');
    if (!section || !section.groups || index >= section.groups.length) return '';

    let start = 1;
    for (let i = 0; i < index; i++) {
      start += section.groups[i].size;
    }
    const end = start + section.groups[index].size - 1;
    return `Items ${start} - ${end}`;
  }

  onPointsChange(pt: PointSection) {
    this.savedPoints[pt.key] = pt.pointsPerItem;
    this.onConfigChange();
  }

  clearValues() {
    Object.keys(this.savedPoints).forEach(key => this.savedPoints[key] = 0);
    this.onConfigChange();
  }

  saveWeights() {
    console.log('Weights saved:', this.pointSections);
    this.autoSaveDraft(true);
  }

  get choiceLetters(): string[] {
    return ['A', 'B', 'C', 'D', 'E'].slice(0, Number(this.numberOfChoices));
  }

  /** Validate date input */
  validateExamDate(): string | null {
    if (!this.examDate) {
      return 'Please select an exam date.';
    }

    const examDateObj = new Date(this.examDate);
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    if (isNaN(examDateObj.getTime())) {
      return 'Invalid date format.';
    }

    if (examDateObj < today) {
      return 'Exam date cannot be in the past. Please select a future date.';
    }

    return null;
  }



  /** Validate all form fields before proceeding */
  validateForm(): boolean {
    this.formErrors = {};

    // Validate class selection
    if (!this.selectedClassIds || this.selectedClassIds.length === 0) {
      this.formErrors.class = 'Please select at least one class.';
    }

    // Validate exam title
    if (!this.examTitle || this.examTitle.trim() === '') {
      this.formErrors.title = 'Please enter an exam title.';
    } else if (this.examTitle.trim().length < 3) {
      this.formErrors.title = 'Exam title must be at least 3 characters long.';
    }

    // Validate exam date
    const dateError = this.validateExamDate();
    if (dateError) {
      this.formErrors.date = dateError;
    }

    return Object.keys(this.formErrors).length === 0;
  }

  // Helpers to chunk exam items for the print layout
  get studentIdDigits(): number[] {
    return [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  }

  get studentIdColumnsArray(): number[] {
    return Array.from({ length: 12 }, (_, i) => i + 1); // 12-digit LRN
  }

  get mcColumns(): any[][] {
    const section = this.sections.find(s => s.key === 'multipleChoice');
    if (!section || !section.enabled) return [];
    const items = Array.from({ length: section.selected }, (_, i) => i + 1);
    const columns = [];
    for (let i = 0; i < items.length; i += 10) {
      columns.push(items.slice(i, i + 10));
    }
    return columns;
  }

  get idColumns(): any[][] {
    const section = this.sections.find(s => s.key === 'identification');
    if (!section || !section.enabled) return [];
    const mcSection = this.sections.find(s => s.key === 'multipleChoice');
    const startNum = (mcSection && mcSection.enabled) ? mcSection.selected + 1 : 1;
    const items = Array.from({ length: section.selected }, (_, i) => startNum + i);
    const columns = [];
    for (let i = 0; i < items.length; i += 5) {
      columns.push(items.slice(i, i + 5));
    }
    return columns;
  }

  get mcBlocks(): any[][][] {
    const cols = this.mcColumns;
    const blocks = [];
    for (let i = 0; i < cols.length; i += 3) {
      blocks.push(cols.slice(i, i + 3));
    }
    return blocks;
  }

  get idBlocks(): any[][][] {
    const cols = this.idColumns;
    const blocks = [];
    for (let i = 0; i < cols.length; i += 2) {
      blocks.push(cols.slice(i, i + 2));
    }
    return blocks;
  }

  get enumColumns(): any[][] {
    const section = this.sections.find(s => s.key === 'enumeration');
    if (!section || !section.enabled) return [];

    let startNum = 1;
    const mcSection = this.sections.find(s => s.key === 'multipleChoice');
    const idSection = this.sections.find(s => s.key === 'identification');
    if (mcSection && mcSection.enabled) startNum += mcSection.selected;
    if (idSection && idSection.enabled) startNum += idSection.selected;

    const items = Array.from({ length: section.selected }, (_, i) => startNum + i);
    const columns = [];
    for (let i = 0; i < items.length; i += 5) {
      columns.push(items.slice(i, i + 5));
    }
    return columns;
  }

  get tfColumns(): any[][] {
    const section = this.sections.find(s => s.key === 'trueOrFalse');
    if (!section || !section.enabled) return [];

    let startNum = 1;
    const mcSection = this.sections.find(s => s.key === 'multipleChoice');
    const idSection = this.sections.find(s => s.key === 'identification');
    const enumSection = this.sections.find(s => s.key === 'enumeration');
    if (mcSection && mcSection.enabled) startNum += mcSection.selected;
    if (idSection && idSection.enabled) startNum += idSection.selected;
    if (enumSection && enumSection.enabled) startNum += enumSection.selected;

    const items = Array.from({ length: section.selected }, (_, i) => startNum + i);
    const columns = [];
    for (let i = 0; i < items.length; i += 10) {
      columns.push(items.slice(i, i + 10));
    }
    return columns;
  }

  get enumBlocks(): any[][][] {
    const cols = this.enumColumns;
    const blocks = [];
    for (let i = 0; i < cols.length; i += 2) {
      blocks.push(cols.slice(i, i + 2));
    }
    return blocks;
  }

  get tfBlocks(): any[][][] {
    const cols = this.tfColumns;
    const blocks = [];
    for (let i = 0; i < cols.length; i += 3) {
      blocks.push(cols.slice(i, i + 3));
    }
    return blocks;
  }

  /** Advance from Step 1 → Step 2 */
  proceedToAnswerKey() {
    if (!this.validateForm()) {
      const errorMessages = Object.values(this.formErrors).filter(err => err);
      this.modalTitle = 'Validation Error';
      this.modalMessage = errorMessages.join('\n\n');
      this.modalType = 'error';
      this.showModal = true;
      this.cdr.detectChanges();
      return;
    }

    // Build answer-key tabs from the enabled sections
    this.answerTabs = this.sections
      .filter(s => s.enabled)
      .map(s => ({
        key: s.key as QuestionType,
        label: s.pointName,
        icon: this.tabIconMap[s.key] || 'quiz',
        itemCount: s.selected,
        pointsPerItem: this.savedPoints[s.key] ?? s.defaultPoints,
        options: this.getOptionsForKey(s.key)
      }));

    // Initialize answer structures (preserve existing)
    if (!this.answers) this.answers = {};
    if (!this.textAnswers) this.textAnswers = {};

    for (const tab of this.answerTabs) {
      if (!this.answers[tab.key]) this.answers[tab.key] = {};
      if (!this.textAnswers[tab.key]) this.textAnswers[tab.key] = {};

      for (let i = 1; i <= tab.itemCount; i++) {
        if (!this.answers[tab.key][i]) this.answers[tab.key][i] = new Set<string>();
        if (this.textAnswers[tab.key][i] === undefined) this.textAnswers[tab.key][i] = '';
      }
    }

    this.activeAnswerTab = this.answerTabs[0]?.key ?? 'multipleChoice';
    this.currentStep = 'answerKey';
    this.autoSaveDraft(true);
  }

  private tabIconMap: Record<string, string> = {
    multipleChoice: 'radio_button_checked',
    identification: 'edit',
    enumeration: 'format_list_numbered',
    trueOrFalse: 'compare_arrows'
  };

  private getOptionsForKey(key: string): string[] {
    if (key === 'multipleChoice') return ['A', 'B', 'C', 'D', 'E'].slice(0, Number(this.numberOfChoices));
    if (key === 'trueOrFalse') return ['T', 'F'];
    return []; // identification / enumeration use text input
  }

  /** Go back to Step 1 */
  goBackToConfig() {
    this.currentStep = 'configure';
    this.autoSaveDraft(true);
  }

  /* ============================
     STEP 2 — Answer Key Generator
     ============================ */
  activeAnswerTab: QuestionType = 'multipleChoice';
  answerTabs: AnswerTabConfig[] = [];
  answers: Record<string, Record<number, Set<string>>> = {};
  textAnswers: Record<string, Record<number, string>> = {};

  get currentAnswerTab(): AnswerTabConfig {
    return this.answerTabs.find(t => t.key === this.activeAnswerTab)!;
  }

  get currentTabItemNumbers(): number[] {
    return Array.from({ length: this.currentAnswerTab.itemCount }, (_, i) => i + 1);
  }

  get leftColumnItems(): number[] {
    const items = this.currentTabItemNumbers;
    return items.slice(0, Math.ceil(items.length / 2));
  }

  get rightColumnItems(): number[] {
    const items = this.currentTabItemNumbers;
    return items.slice(Math.ceil(items.length / 2));
  }

  get currentTabTotal(): number {
    return this.currentAnswerTab.itemCount * this.currentAnswerTab.pointsPerItem;
  }

  get completedItems(): number {
    const tab = this.currentAnswerTab;
    let count = 0;
    if (tab.key === 'identification' || tab.key === 'enumeration') {
      for (let i = 1; i <= tab.itemCount; i++) {
        if (this.textAnswers[tab.key]?.[i]?.trim()) count++;
      }
    } else {
      for (let i = 1; i <= tab.itemCount; i++) {
        if (this.answers[tab.key]?.[i]?.size > 0) count++;
      }
    }
    return count;
  }

  get completionPercent(): number {
    if (this.currentAnswerTab.itemCount === 0) return 0;
    return Math.round((this.completedItems / this.currentAnswerTab.itemCount) * 100);
  }

  get remainingItems(): number {
    return this.currentAnswerTab.itemCount - this.completedItems;
  }

  isAnswerSelected(itemNum: number, option: string): boolean {
    return this.answers[this.activeAnswerTab]?.[itemNum]?.has(option) ?? false;
  }

  isMultiSelected(itemNum: number): boolean {
    return (this.answers[this.activeAnswerTab]?.[itemNum]?.size ?? 0) > 1;
  }

  getSelectedAnswersCount(itemNum: number): number {
    return this.answers[this.activeAnswerTab]?.[itemNum]?.size ?? 0;
  }

  getBubbleTooltip(itemNum: number, option: string): string {
    const isSelected = this.isAnswerSelected(itemNum, option);
    const isMulti = this.isMultiSelected(itemNum);
    if (isSelected) {
      if (isMulti) {
        return `Option ${option} is selected. Double-click to remove from valid answers, or single-click to make it the only answer.`;
      }
      return `Option ${option} is selected. Single-click to unselect, or double-click another bubble to multi-select.`;
    }
    return `Single-click to select ${option} as correct answer. Double-click for multiple valid answers.`;
  }

  onBubbleClick(itemNum: number, option: string, event: MouseEvent): void {
    event.preventDefault();

    // Keyboard shortcut / modifier key support (Ctrl / Cmd / Shift) for instant multi-select toggle
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      this.cancelPendingBubbleClick();
      this.toggleMultiAnswer(itemNum, option);
      this.autoSaveDraft();
      return;
    }

    // Double-click detection: if a click is already pending on the EXACT same bubble
    if (
      this.bubbleClickTimer &&
      this.pendingBubbleClick?.itemNum === itemNum &&
      this.pendingBubbleClick?.option === option
    ) {
      this.cancelPendingBubbleClick();
      this.toggleMultiAnswer(itemNum, option);
      this.autoSaveDraft();
      return;
    }

    // If there was a pending click on a DIFFERENT bubble, commit it immediately without waiting
    if (this.bubbleClickTimer && this.pendingBubbleClick) {
      const prev = this.pendingBubbleClick;
      this.cancelPendingBubbleClick();
      this.applySingleSelect(prev.itemNum, prev.option);
    }

    // Schedule single-click with brief debounce delay to detect double-click
    this.pendingBubbleClick = { itemNum, option };
    this.bubbleClickTimer = setTimeout(() => {
      this.applySingleSelect(itemNum, option);
      this.cancelPendingBubbleClick();
      this.autoSaveDraft();
      this.cdr.detectChanges();
    }, 220);
  }

  private cancelPendingBubbleClick(): void {
    if (this.bubbleClickTimer) {
      clearTimeout(this.bubbleClickTimer);
      this.bubbleClickTimer = null;
    }
    this.pendingBubbleClick = null;
  }

  applySingleSelect(itemNum: number, option: string): void {
    if (!this.answers[this.activeAnswerTab]) {
      this.answers[this.activeAnswerTab] = {};
    }
    if (!this.answers[this.activeAnswerTab][itemNum]) {
      this.answers[this.activeAnswerTab][itemNum] = new Set<string>();
    }
    const set = this.answers[this.activeAnswerTab][itemNum];

    // If already the only selected answer, single click unselects it
    if (set.size === 1 && set.has(option)) {
      set.clear();
    } else {
      // Otherwise, set it as the single correct answer
      set.clear();
      set.add(option);
    }
  }

  selectAnswer(itemNum: number, option: string): void {
    this.applySingleSelect(itemNum, option);
    this.autoSaveDraft();
  }

  toggleMultiAnswer(itemNum: number, option: string, event?: MouseEvent): void {
    if (event) {
      event.preventDefault();
    }
    if (!this.answers[this.activeAnswerTab]) {
      this.answers[this.activeAnswerTab] = {};
    }
    if (!this.answers[this.activeAnswerTab][itemNum]) {
      this.answers[this.activeAnswerTab][itemNum] = new Set<string>();
    }
    const set = this.answers[this.activeAnswerTab][itemNum];

    if (set.has(option)) {
      set.delete(option);
    } else {
      set.add(option);
    }
  }

  onTextChange(itemNum: number) {
    const text = this.textAnswers[this.activeAnswerTab][itemNum];
    const set = this.answers[this.activeAnswerTab][itemNum];
    if (text?.trim()) {
      set.clear();
      set.add('answered');
    } else {
      set.clear();
    }
    this.autoSaveDraft();
  }

  switchAnswerTab(key: QuestionType) {
    this.activeAnswerTab = key;
    this.autoSaveDraft(true);
  }

  finalizeAnswerKey() {
    let allComplete = true;
    for (const tab of this.answerTabs) {
      for (let i = 1; i <= tab.itemCount; i++) {
        if (tab.key === 'identification' || tab.key === 'enumeration') {
          if (!this.textAnswers[tab.key]?.[i]?.trim()) { allComplete = false; break; }
        } else {
          if (!this.answers[tab.key]?.[i]?.size) { allComplete = false; break; }
        }
      }
      if (!allComplete) break;
    }

    if (!allComplete) {
      this.modalTitle = 'Incomplete Key';
      this.modalMessage = 'Please complete all items in all sections before finalizing the answer key.';
      this.modalType = 'error';
      this.showModal = true;
      return;
    }

    const answerKey: Record<string, any> = {};
    for (const tab of this.answerTabs) {
      answerKey[tab.key] = {};
      for (let i = 1; i <= tab.itemCount; i++) {
        if (tab.key === 'identification' || tab.key === 'enumeration') {
          answerKey[tab.key][i] = this.textAnswers[tab.key][i];
        } else {
          answerKey[tab.key][i] = Array.from(this.answers[tab.key][i]);
        }
      }
    }

    // Update sections with saved points before sending
    const finalConfig = this.sections.map(s => {
      const configItem: any = {
        ...s,
        defaultPoints: this.savedPoints[s.key] ?? s.defaultPoints
      };
      if (s.key === 'multipleChoice') {
        configItem.numberOfChoices = Number(this.numberOfChoices);
      }
      return configItem;
    });

    const payload = {
      class_id: this.selectedClassIds[0], // backward compatibility
      class_ids: this.selectedClassIds,
      exam_title: this.examTitle,
      total_items: this.answerTabs.reduce((sum, t) => sum + t.itemCount, 0),
      config: finalConfig,
      answer_key: answerKey,
      exam_date: this.examDate
    };

    this.http.post(`${environment.apiUrl}/api/exams`, payload).subscribe({
      next: () => {
        this.completeOnboarding();
        this.clearDraftStorage();
        this.hasDraft = false;
        this.hasRestoredDraft = false;
        this.modalTitle = 'Success!';
        this.modalMessage = 'Answer key finalized and saved successfully.';
        this.modalType = 'success';
        this.showGeneratePdf = true;
        this.showModal = true;
        this.cdr.detectChanges();
      },
      error: (err) => {
        this.modalTitle = 'Error';
        this.modalMessage = err.error?.error || 'Failed to save exam.';
        this.modalType = 'error';
        this.showGeneratePdf = false;
        this.showModal = true;
        this.cdr.detectChanges();
      }
    });
  }

  onCustomItemsChange(section: ExamSection) {
    if (section.selected === null || section.selected === undefined || section.selected < 1) {
      section.selected = 1;
    }
    if (section.selected > 100) {
      section.selected = 100;
    }
    if (section.key === 'enumeration') {
      section.groups = [{ size: section.selected, strictOrder: false }];
    }
    this.onConfigChange();
    this.cdr.detectChanges();
  }

  importJsonKey(event: any) {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e: any) => {
      try {
        const rawData = JSON.parse(e.target.result);
        const data = rawData.answer_key || rawData.answerKey || rawData;

        // Auto-fill exam metadata if included in the JSON payload
        if ((!this.examTitle || !this.examTitle.trim()) && (rawData.examTitle || rawData.title)) {
          this.examTitle = String(rawData.examTitle || rawData.title).trim();
        }
        if (rawData.paperSize) this.paperSize = rawData.paperSize;
        if (rawData.examDate) this.examDate = rawData.examDate;
        if (rawData.numberOfChoices) this.numberOfChoices = Number(rawData.numberOfChoices);
        if ((!this.selectedClassIds || this.selectedClassIds.length === 0) && this.classes.length > 0) {
          this.selectedClassIds = [this.classes[0].id];
        }

        // Auto-configure sections & item counts strictly from JSON keys
        let enabledAny = false;
        for (const section of this.sections) {
          const secData = data[section.key];
          if (secData && typeof secData === 'object') {
            const keys = Object.keys(secData);
            if (keys.length > 0) {
              section.enabled = true;
              section.selected = keys.length;
              if (section.key === 'enumeration') {
                section.groups = [{ size: keys.length, strictOrder: false }];
              }
              enabledAny = true;
            } else {
              section.enabled = false;
            }
          } else {
            section.enabled = false;
          }
        }

        if (!enabledAny) {
          throw new Error('No recognizable answer sections found in JSON.');
        }

        // Auto-detect 5 choices if 'E' appears in MC answers
        if (data.multipleChoice && typeof data.multipleChoice === 'object') {
          const hasE = Object.values(data.multipleChoice).some(v => {
            const arr = Array.isArray(v) ? v : String(v || '').split(',');
            return arr.some(x => String(x).toUpperCase().trim() === 'E');
          });
          if (hasE && Number(this.numberOfChoices) < 5) {
            this.numberOfChoices = 5;
          }
        }

        // Build answerTabs & pre-populate answers directly (no validation error gate)
        this.usedMasterKey = true;
        this.buildAnswerTabsFromSections();
        this.populateAnswersFromJSON(data);

        // Send user to customization screen to review detected metadata, weights & imported values
        this.formErrors = {};
        this.currentStep = 'configure';
        this.autoSaveDraft(true);

        const totalItems = this.enabledSections.reduce((sum, s) => sum + s.selected, 0);
        this.modalTitle = 'JSON Key Imported!';
        this.modalMessage = `Detected ${this.enabledSections.length} section${this.enabledSections.length === 1 ? '' : 's'} (${totalItems} items). Review your exam details, point weights, and imported values below before proceeding.`;
        this.modalType = 'success';
        this.showGeneratePdf = false;
        this.showModal = true;
        this.cdr.detectChanges();
      } catch (err) {
        this.modalTitle = 'Import Error';
        this.modalMessage = 'Invalid JSON file format or missing answer key sections.';
        this.modalType = 'error';
        this.showGeneratePdf = false;
        this.showModal = true;
        this.cdr.detectChanges();
      }
      event.target.value = '';
    };
    reader.readAsText(file);
  }

  private buildAnswerTabsFromSections(): void {
    this.answerTabs = this.sections
      .filter(s => s.enabled)
      .map(s => ({
        key: s.key as QuestionType,
        label: s.pointName,
        icon: this.tabIconMap[s.key] || 'quiz',
        itemCount: s.selected,
        pointsPerItem: this.savedPoints[s.key] ?? s.defaultPoints,
        options: this.getOptionsForKey(s.key)
      }));

    this.answers = {};
    this.textAnswers = {};
    for (const tab of this.answerTabs) {
      this.answers[tab.key] = {};
      this.textAnswers[tab.key] = {};
      for (let i = 1; i <= tab.itemCount; i++) {
        this.answers[tab.key][i] = new Set<string>();
        this.textAnswers[tab.key][i] = '';
      }
    }
    this.activeAnswerTab = this.answerTabs[0]?.key ?? 'multipleChoice';
  }

  getScannedSectionPreview(sectionKey: string): Array<{ itemNumber: number; value: string; isBlank: boolean }> {
    const section = this.sections.find(s => s.key === sectionKey);
    if (!section || !section.enabled) return [];

    // Compute global starting item number matching printed sheet order
    let startItem = 1;
    const order = ['multipleChoice', 'identification', 'enumeration', 'trueOrFalse'];
    for (const key of order) {
      if (key === sectionKey) break;
      const s = this.sections.find(sec => sec.key === key);
      if (s && s.enabled) startItem += s.selected;
    }

    const items: Array<{ itemNumber: number; value: string; isBlank: boolean }> = [];
    for (let i = 1; i <= section.selected; i++) {
      let displayVal = '';
      if (sectionKey === 'identification' || sectionKey === 'enumeration') {
        displayVal = (this.textAnswers?.[sectionKey]?.[i] || '').trim();
      } else {
        const setVals = this.answers?.[sectionKey]?.[i];
        displayVal = setVals ? Array.from(setVals).join(', ') : '';
      }
      items.push({
        itemNumber: startItem + i - 1,
        value: displayVal || 'BLANK',
        isBlank: !displayVal
      });
    }
    return items;
  }

  populateAnswersFromJSON(jsonAnswers: any) {
    for (const key of Object.keys(jsonAnswers)) {
      const sectionKey = key as any;
      const sectionAnswers = jsonAnswers[key];
      if (this.answers[sectionKey]) {
        for (const idxStr of Object.keys(sectionAnswers)) {
          const idx = parseInt(idxStr, 10);
          const val = sectionAnswers[idxStr];
          
          if (sectionKey === 'identification' || sectionKey === 'enumeration') {
            this.textAnswers[sectionKey][idx] = String(val);
            this.answers[sectionKey][idx].clear();
            if (String(val).trim()) this.answers[sectionKey][idx].add('answered');
          } else {
            this.answers[sectionKey][idx].clear();
            if (Array.isArray(val)) {
              val.forEach(v => this.answers[sectionKey][idx].add(String(v)));
            } else if (val) {
              this.answers[sectionKey][idx].add(String(val));
            }
          }
        }
      }
    }
    this.cdr.detectChanges();
  }

  autoconfigureFromMasterKey(scanData: any) {
    const parsedAnswers = scanData?.answers || scanData || {};
    const rawSections = scanData?.sections || [];

    const mcSection = this.sections.find(s => s.key === 'multipleChoice');
    const idSection = this.sections.find(s => s.key === 'identification');
    const enumSection = this.sections.find(s => s.key === 'enumeration');
    const tfSection = this.sections.find(s => s.key === 'trueOrFalse');

    // 1. If explicit sections were detected from printed headers (e.g., PART II: IDENTIFICATION, PART III: ENUMERATION)
    if (Array.isArray(rawSections) && rawSections.length > 0) {
      const mcSec = rawSections.find((s: any) => s.key === 'multipleChoice' || String(s.key || '').toLowerCase().includes('multiple'));
      const idSec = rawSections.find((s: any) => s.key === 'identification' || String(s.key || '').toLowerCase().includes('ident'));
      const enumSec = rawSections.find((s: any) => s.key === 'enumeration' || String(s.key || '').toLowerCase().includes('enum'));
      const tfSec = rawSections.find((s: any) => s.key === 'trueOrFalse' || String(s.key || '').toLowerCase().includes('true'));

      const getCount = (sec: any) => {
        if (!sec) return 0;
        if (typeof sec.itemCount === 'number' && sec.itemCount > 0) return sec.itemCount;
        if (typeof sec.count === 'number' && sec.count > 0) return sec.count;
        if (typeof sec.endItem === 'number' && typeof sec.startItem === 'number' && sec.endItem >= sec.startItem) {
          return sec.endItem - sec.startItem + 1;
        }
        return 0;
      };

      const mcCount = getCount(mcSec);
      const idCount = getCount(idSec);
      const enumCount = getCount(enumSec);
      const tfCount = getCount(tfSec);

      if (mcSection) {
        mcSection.enabled = mcCount > 0;
        if (mcCount > 0) mcSection.selected = mcCount;
      }
      if (idSection) {
        idSection.enabled = idCount > 0;
        if (idCount > 0) idSection.selected = idCount;
      }
      if (enumSection) {
        enumSection.enabled = enumCount > 0;
        if (enumCount > 0) {
          enumSection.selected = enumCount;
          enumSection.groups = [{ size: enumCount, strictOrder: false }];
        }
      }
      if (tfSection) {
        tfSection.enabled = tfCount > 0;
        if (tfCount > 0) tfSection.selected = tfCount;
      }
    } else {
      // 2. Fallback: Parse from answers map
      let mcCount = 0;
      let tfCount = 0;
      let textCount = 0;

      for (const key of Object.keys(parsedAnswers)) {
        const val = String(parsedAnswers[key]).trim().toUpperCase();
        if (!val || val === 'NULL' || val === 'UNDEFINED') continue;
        
        const parts = val.split(',').map(s => s.trim()).filter(Boolean);
        const isMc = parts.length > 0 && parts.every(p => ['A', 'B', 'C', 'D', 'E', 'INVALID_MULTIPLE'].includes(p));
        const isTf = parts.length > 0 && parts.every(p => ['T', 'F'].includes(p));

        if (isMc) {
          mcCount++;
        } else if (isTf) {
          tfCount++;
        } else {
          textCount++;
        }
      }

      if (mcSection) { 
        mcSection.enabled = mcCount > 0; 
        mcSection.selected = mcCount > 0 ? mcCount : 10; 
      }
      if (tfSection) { 
        tfSection.enabled = tfCount > 0; 
        tfSection.selected = tfCount > 0 ? tfCount : 10; 
      }

      if (textCount > 0) {
        // If both identification and enumeration were active, divide between them instead of merging all into identification
        if (idSection?.enabled && enumSection?.enabled) {
          const totalPlanned = (idSection.selected || 5) + (enumSection.selected || 5);
          const idShare = Math.round((idSection.selected / totalPlanned) * textCount);
          const finalId = Math.max(1, Math.min(idShare, textCount - 1));
          const finalEnum = textCount - finalId;

          idSection.enabled = true;
          idSection.selected = finalId;

          enumSection.enabled = true;
          enumSection.selected = finalEnum;
          enumSection.groups = [{ size: finalEnum, strictOrder: false }];
        } else if (enumSection?.enabled && !idSection?.enabled) {
          enumSection.selected = textCount;
          enumSection.groups = [{ size: textCount, strictOrder: false }];
        } else {
          if (idSection) {
            idSection.enabled = true;
            idSection.selected = textCount;
          }
          if (enumSection) {
            enumSection.enabled = false;
          }
        }
      } else {
        if (idSection) idSection.enabled = false;
        if (enumSection) enumSection.enabled = false;
      }
    }

    // Fallback: at least one section enabled
    if (!mcSection?.enabled && !idSection?.enabled && !enumSection?.enabled && !tfSection?.enabled) {
      if (mcSection) {
        mcSection.enabled = true;
        mcSection.selected = 10;
      }
    }

    this.onConfigChange();
    this.cdr.detectChanges();
  }

  openMasterKeySourceModal() {
    this.showScanSourceModal = true;
    this.cdr.detectChanges();
  }

  chooseJsonImport(jsonInput: HTMLInputElement) {
    this.closeScanSourceModal();
    jsonInput.click();
  }

  closeScanSourceModal() {
    this.showScanSourceModal = false;
    this.cdr.detectChanges();
  }

  isMobileDevice(): boolean {
    return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) || (window.innerWidth <= 768);
  }

  chooseCamera(cameraInput: HTMLInputElement) {
    this.closeScanSourceModal();
    if (this.isMobileDevice()) {
      cameraInput.click();
    } else {
      this.openWebcamModal();
    }
  }

  chooseGallery(galleryInput: HTMLInputElement) {
    this.closeScanSourceModal();
    galleryInput.click();
  }

  openWebcamModal() {
    this.showWebcamModal = true;
    this.cdr.detectChanges();
    setTimeout(async () => {
      try {
        const videoEl = document.getElementById('master-key-webcam-video') as HTMLVideoElement;
        this.videoStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }
        });
        if (videoEl && this.videoStream) {
          videoEl.srcObject = this.videoStream;
        }
      } catch (err) {
        console.error('Error accessing webcam on master key scanner:', err);
        alert('Could not access camera. Please ensure camera permissions are granted or upload your file using Gallery.');
        this.closeWebcamModal();
      }
    }, 100);
  }

  closeWebcamModal() {
    this.showWebcamModal = false;
    if (this.videoStream) {
      this.videoStream.getTracks().forEach(track => track.stop());
      this.videoStream = null;
    }
    this.cdr.detectChanges();
  }

  captureWebcamSnapshot() {
    const videoEl = document.getElementById('master-key-webcam-video') as HTMLVideoElement;
    if (!videoEl) return;

    const canvas = document.createElement('canvas');
    canvas.width = videoEl.videoWidth || 1280;
    canvas.height = videoEl.videoHeight || 720;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => {
        if (blob) {
          const file = new File([blob], `master-key-scan-${Date.now()}.png`, { type: 'image/png' });
          this.closeWebcamModal();
          this.processMasterKeyFiles([file]);
        }
      }, 'image/png');
    }
  }

  onMasterKeyFilesSelected(event: any) {
    const files = Array.from(event.target.files) as File[];
    event.target.value = '';
    if (files.length > 0) {
      this.processMasterKeyFiles(files);
    }
  }

  scanMasterKey(event: any) {
    this.onMasterKeyFilesSelected(event);
  }

  processMasterKeyFiles(files: File[]) {
    if (files.length === 0) return;

    const validationError = this.scanService.validateFiles(files);
    if (validationError) {
      this.modalTitle = 'Scan Failed';
      this.modalMessage = validationError;
      this.modalType = 'error';
      this.showGeneratePdf = false;
      this.showModal = true;
      this.cdr.detectChanges();
      return;
    }

    this.scanInitiatedFromChooser = this.currentStep === 'choose';

    if (this.scannedPreviewUrl) {
      URL.revokeObjectURL(this.scannedPreviewUrl);
    }
    this.scannedPreviewUrl = URL.createObjectURL(files[0]);
    this.startScanTimer();

    // Cache the form state globally so we can restore it if the user navigates away and comes back
    this.scanService.examConfigCache = {
      examTitle: this.examTitle,
      paperSize: this.paperSize,
      examDate: this.examDate,
      numberOfChoices: this.numberOfChoices,
      selectedClassIds: [...this.selectedClassIds],
      sections: JSON.parse(JSON.stringify(this.sections)),
      savedPoints: JSON.parse(JSON.stringify(this.savedPoints))
    };
    
    this.modalTitle = 'Scanning Master Key...';
    this.modalMessage = 'Please wait while the AI analyzes the answer sheet.';
    this.modalType = 'loading';
    this.showGeneratePdf = false;
    this.showModal = true;
    
    this.scanService.showGlobalWidget.next(false); // hide global widget while modal is open
    this.scanService.startGlobalScan(files);
  }

  reopenScanModal() {
    if (this.isScanningMasterKey || this.scanService.isScanningMasterKey.value) {
      this.modalTitle = 'Scanning Master Key...';
      this.modalMessage = 'Please wait while the AI analyzes the answer sheet.';
      this.modalType = 'loading';
      this.showModal = true;
      this.startScanTimer();
      this.scanService.showGlobalWidget.next(false);
      this.cdr.detectChanges();
    } else if (this.scanReady || this.scanService.scanReady.value) {
      this.applyScannedAnswers();
    } else if (this.scanService.scanError.value) {
      this.modalTitle = 'Scan Failed';
      this.modalMessage = this.scanService.scanError.value;
      this.modalType = 'error';
      this.showGeneratePdf = false;
      this.showModal = true;
      this.scanService.showGlobalWidget.next(false);
      this.cdr.detectChanges();
    }
  }

  applyScannedAnswers() {
    this.stopScanTimer();
    if (this.scannedPreviewUrl) {
      URL.revokeObjectURL(this.scannedPreviewUrl);
      this.scannedPreviewUrl = null;
    }
    const scanResult = this.scanService.parsedScanResult.value;
    const answers = scanResult?.answers || this.parsedScanAnswers || this.scanService.parsedScanAnswers.value;
    if (answers) {
      this.parsedScanAnswers = answers;
      this.usedMasterKey = true;

      // Restore form metadata from cache (examTitle, paperSize, etc.) but DO NOT overwrite sections structure with pre-scan cache!
      if (this.scanService.examConfigCache) {
        const cache = this.scanService.examConfigCache;
        if (!this.examTitle || this.examTitle.trim() === '') this.examTitle = cache.examTitle;
        if (cache.paperSize) this.paperSize = cache.paperSize;
        if (cache.examDate) this.examDate = cache.examDate;
        if (cache.numberOfChoices) this.numberOfChoices = cache.numberOfChoices;
        if ((!this.selectedClassIds || this.selectedClassIds.length === 0) && cache.selectedClassIds) {
          this.selectedClassIds = [...cache.selectedClassIds];
        }
        if (cache.savedPoints) {
          this.savedPoints = { ...this.savedPoints, ...cache.savedPoints };
        }
      }

      // Auto-fill Exam Title from scanned sheet if user hasn't typed one yet
      if ((!this.examTitle || this.examTitle.trim() === '') && scanResult?.examTitle) {
        this.examTitle = String(scanResult.examTitle).trim();
      }

      // Default to first available class if none selected yet
      if ((!this.selectedClassIds || this.selectedClassIds.length === 0) && this.classes.length > 0) {
        this.selectedClassIds = [this.classes[0].id];
      }

      // Auto-detect 5 choices if 'E' is present in scanned MC answers
      const hasChoiceE = Object.values(answers).some(val => {
        const parts = String(val || '').toUpperCase().split(',').map(p => p.trim());
        return parts.includes('E');
      });
      if (hasChoiceE && Number(this.numberOfChoices) < 5) {
        this.numberOfChoices = 5;
      }

      // 1. Auto-configure sections & item counts from the scan
      this.autoconfigureFromMasterKey(scanResult || answers);

      // 2. Build answerTabs and pre-populate all scanned answers immediately (without triggering validation errors)
      this.buildAnswerTabsFromSections();

      const populatedCount = this.populateAnswersFromMasterKey(answers, false);
      this.scanService.clearGlobalScanState();

      const totalItems = this.enabledSections.reduce((sum, s) => sum + s.selected, 0);
      const sectionCount = this.enabledSections.length;

      // Always land on the customization screen so the user can see and edit the scanned
      // exam title, classes, point weights, and preview all scanned answer values before finalizing.
      this.scanInitiatedFromChooser = false;
      this.formErrors = {};
      this.currentStep = 'configure';
      this.autoSaveDraft(true);
      this.modalTitle = 'Master Key Scanned!';
      const titleLabel = this.examTitle ? `"${this.examTitle}"` : 'your exam';
      this.modalMessage = `Detected ${titleLabel} with ${sectionCount} section${sectionCount === 1 ? '' : 's'} (${totalItems} items) and pre-filled ${populatedCount} answer${populatedCount === 1 ? '' : 's'}. Review and customize the scanned details below before finalizing.`;
      this.modalType = 'success';
      this.showGeneratePdf = false;
      this.showModal = true;

      this.cdr.detectChanges();
    }
  }

  minimizeScan() {
    this.showModal = false;
    this.scanService.showGlobalWidget.next(true);
  }

  dismissScan(event: Event) {
    event.stopPropagation();
    this.scanService.clearGlobalScanState();
  }
  
  populateAnswersFromMasterKey(scannedAnswers: any, showModal: boolean = true): number {
    let currentGlobalNum = 1;
    let populatedCount = 0;
    const globalToLocalMap = new Map<number, {tabKey: string, localNum: number}>();
    
    for (const tab of this.answerTabs) {
      for (let i = 1; i <= tab.itemCount; i++) {
        globalToLocalMap.set(currentGlobalNum, { tabKey: tab.key, localNum: i });
        currentGlobalNum++;
      }
    }
  
    for (const globalNumStr of Object.keys(scannedAnswers)) {
      const globalNum = parseInt(globalNumStr, 10);
      const scannedVal = scannedAnswers[globalNumStr];
      
      if (!scannedVal) continue;
      
      const mapping = globalToLocalMap.get(globalNum);
      if (!mapping) continue;
  
      const { tabKey, localNum } = mapping;
      
      if (tabKey === 'identification' || tabKey === 'enumeration') {
        const cleanVal = String(scannedVal).trim();
        this.textAnswers[tabKey][localNum] = cleanVal;
        this.answers[tabKey][localNum].clear();
        if (cleanVal) {
          this.answers[tabKey][localNum].add('answered');
          populatedCount++;
        }
      } else {
        this.answers[tabKey][localNum].clear();
        if (scannedVal && scannedVal !== 'INVALID_MULTIPLE') {
          const parts = Array.isArray(scannedVal) ? scannedVal : String(scannedVal).split(',');
          let addedAny = false;
          for (const part of parts) {
            const valStr = String(part).toUpperCase().trim();
            if (valStr && valStr !== 'INVALID_MULTIPLE') {
              this.answers[tabKey][localNum].add(valStr);
              addedAny = true;
            }
          }
          if (addedAny) populatedCount++;
        }
      }
    }
    
    if (showModal) {
      this.modalTitle = 'Scan Complete';
      this.modalMessage = 'Master Key has been imported successfully. Please review the populated answers.';
      this.modalType = 'success';
      this.showGeneratePdf = false;
      this.showModal = true;
    }
    this.cdr.detectChanges();
    return populatedCount;
  }

  printExam() {
    window.print();
  }
}
