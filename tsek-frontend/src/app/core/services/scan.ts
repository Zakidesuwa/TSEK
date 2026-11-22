import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpEvent, HttpEventType } from '@angular/common/http';
import { Observable, BehaviorSubject, Subject, from, of, interval, Subscription } from 'rxjs';
import { filter, map, switchMap, catchError, finalize, tap } from 'rxjs/operators';

import { environment } from '../../../environments/environment';

@Injectable({
  providedIn: 'root'
})
export class ScanService {
  private http = inject(HttpClient);
  readonly maxFiles = 5;
  readonly maxFileSizeBytes = 10 * 1024 * 1024;
  
  // Store files temporarily when selected from the dashboard
  private pendingScanFiles: File[] = [];

  // Dynamic telemetry and loading feedback state
  public scanStatusMessage = new BehaviorSubject<string>('Preparing images...');
  public scanActiveModel = new BehaviorSubject<string>('gemini-4-hydrogen');
  public isRetryingOrFallback = new BehaviorSubject<boolean>(false);
  public lastScanTelemetry = new BehaviorSubject<any>(null);

  // Global scan state
  public isScanningMasterKey = new BehaviorSubject<boolean>(false);
  public scanReady = new BehaviorSubject<boolean>(false);
  public parsedScanAnswers = new BehaviorSubject<any>(null);
  public parsedScanResult = new BehaviorSubject<any>(null);
  public scanError = new BehaviorSubject<string | null>(null);
  public showGlobalWidget = new BehaviorSubject<boolean>(false);
  public examConfigCache: any = null;

  // Actions triggered from global widget or UI
  public requestOpenScanModal = new Subject<void>();
  public requestPopulateAnswers = new Subject<void>();

  triggerOpenScanModal() {
    this.requestOpenScanModal.next();
  }

  triggerPopulateAnswers() {
    this.requestPopulateAnswers.next();
  }

  startGlobalScan(files: File[]) {
    const validationError = this.validateFiles(files);
    if (validationError) {
      this.isScanningMasterKey.next(false);
      this.scanReady.next(false);
      this.scanError.next(validationError);
      return;
    }

    this.isScanningMasterKey.next(true);
    this.scanReady.next(false);
    this.parsedScanAnswers.next(null);
    this.parsedScanResult.next(null);
    this.scanError.next(null);
    this.scanStatusMessage.next('Analyzing master key with AI Vision...');

    this.scanImages(files).subscribe({
      next: (res) => {
        const parsedAnswers = res.rawText?.answers;
        if (parsedAnswers) {
          this.parsedScanAnswers.next(parsedAnswers);
          this.parsedScanResult.next(res.rawText);
          this.isScanningMasterKey.next(false);
          this.scanReady.next(true);
        } else {
          this.isScanningMasterKey.next(false);
          this.scanError.next('Could not find any answers on the master key.');
        }
      },
      error: (err) => {
        this.isScanningMasterKey.next(false);
        const userFriendlyMessage = err?.error?.message || (err?.status === 503
          ? 'AI scanning service is currently unavailable due to high demand. Please try again in a few moments.'
          : (err?.error?.error || err?.message || 'Failed to process image.'));
        this.scanError.next(userFriendlyMessage);
      }
    });
  }

  clearGlobalScanState() {
    this.isScanningMasterKey.next(false);
    this.scanReady.next(false);
    this.parsedScanAnswers.next(null);
    this.parsedScanResult.next(null);
    this.scanError.next(null);
    this.showGlobalWidget.next(false);
    this.examConfigCache = null;
    this.isRetryingOrFallback.next(false);
    this.scanStatusMessage.next('Preparing images...');
  }

  setPendingFiles(files: File[]) {
    this.pendingScanFiles = files;
  }

  // Convenience wrapper for single file
  setPendingFile(file: File) {
    this.pendingScanFiles = [file];
  }

  getPendingFiles(): File[] {
    return this.pendingScanFiles;
  }

  // Legacy single-file getter (returns first file or null)
  getPendingFile(): File | null {
    return this.pendingScanFiles.length > 0 ? this.pendingScanFiles[0] : null;
  }

  clearPendingFiles() {
    this.pendingScanFiles = [];
  }

  clearPendingFile() {
    this.clearPendingFiles();
  }

  // Scan multiple images in one API call
  scanImages(files: File[]): Observable<any> {
    return this.scanImagesWithProgress(files).pipe(
      filter((event: HttpEvent<any>) => event.type === HttpEventType.Response),
      map((event: any) => event.body)
    );
  }

  scanImagesWithProgress(files: File[], customSessionId?: string): Observable<HttpEvent<any>> {
    const sessionId = customSessionId || ('scan-' + Date.now() + '-' + Math.random().toString(36).substring(2, 9));
    let pollSubscription: Subscription | null = null;

    const stopPolling = () => {
      if (pollSubscription) {
        pollSubscription.unsubscribe();
        pollSubscription = null;
      }
    };

    const startPolling = () => {
      if (pollSubscription) return;
      pollSubscription = interval(800).pipe(
        switchMap(() => this.http.get<any>(`${environment.apiUrl}/api/scan/status/${sessionId}`).pipe(
          catchError(() => of(null))
        ))
      ).subscribe((status) => {
        if (status && status.message && status.status !== 'idle') {
          this.scanStatusMessage.next(status.message);
          if (status.model) {
            this.scanActiveModel.next(status.model);
          }
          const isRetryOrFb = status.status === 'retrying' || status.status === 'retry_backoff' || status.status === 'fallback' || (status.retryCount > 0);
          this.isRetryingOrFallback.next(isRetryOrFb);
        }
      });
    };

    this.scanStatusMessage.next('Preparing images...');
    this.scanActiveModel.next('gemini-4-hydrogen');
    this.isRetryingOrFallback.next(false);

    return from(this.prepareFilesForUpload(files)).pipe(
      switchMap((preparedFiles) => {
        const formData = new FormData();
        formData.append('scanSessionId', sessionId);
        for (const file of preparedFiles) {
          formData.append('images', file);
        }

        startPolling();

        return this.http.post<any>(`${environment.apiUrl}/api/scan`, formData, {
          observe: 'events',
          reportProgress: true
        });
      }),
      tap({
        next: (event: HttpEvent<any>) => {
          if (event.type === HttpEventType.Response) {
            stopPolling();
            this.isRetryingOrFallback.next(false);
            if (event.body?.telemetry) {
              this.lastScanTelemetry.next(event.body.telemetry);
              console.log(
                `[Gemini Telemetry] Succeeded model: '${event.body.telemetry.model}' ` +
                `with ${event.body.telemetry.retries} model retry(ies) (${event.body.telemetry.totalRetries} chain retries) ` +
                `in ${event.body.telemetry.durationMs}ms`
              );
            }
          }
        },
        error: () => {
          stopPolling();
          this.isRetryingOrFallback.next(false);
        }
      }),
      finalize(() => {
        stopPolling();
      })
    );
  }

  // Legacy single-image scan (still uses the new multi endpoint)
  scanImage(file: File): Observable<any> {
    return this.scanImages([file]);
  }

  validateFiles(files: File[]): string | null {
    if (!files || files.length === 0) {
      return 'Please select at least one image.';
    }

    if (files.length > this.maxFiles) {
      return `You can upload up to ${this.maxFiles} pages per scan.`;
    }

    for (const file of files) {
      if (!file.type.startsWith('image/')) {
        return `Unsupported file type: ${file.name}`;
      }
      if (file.size > this.maxFileSizeBytes) {
        return `${file.name} exceeds the 10MB limit.`;
      }
    }

    return null;
  }

  private async prepareFilesForUpload(files: File[]): Promise<File[]> {
    const compressedFiles: File[] = [];
    for (const file of files) {
      compressedFiles.push(await this.compressImage(file));
    }
    return compressedFiles;
  }

  private async compressImage(file: File): Promise<File> {
    if (!file.type.startsWith('image/')) {
      return file;
    }

    const image = await this.loadImage(file);
    const maxDimension = 1600;
    const ratio = Math.min(1, maxDimension / Math.max(image.width, image.height));
    const targetWidth = Math.max(1, Math.round(image.width * ratio));
    const targetHeight = Math.max(1, Math.round(image.height * ratio));

    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return file;
    }

    ctx.drawImage(image, 0, 0, targetWidth, targetHeight);
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, 'image/jpeg', 0.78);
    });

    if (!blob) {
      return file;
    }

    if (blob.size >= file.size) {
      return file;
    }

    const compressedName = file.name.replace(/\.[^.]+$/, '') + '.jpg';
    return new File([blob], compressedName, { type: 'image/jpeg' });
  }

  private loadImage(file: File): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
      const objectUrl = URL.createObjectURL(file);
      const image = new Image();
      image.onload = () => {
        URL.revokeObjectURL(objectUrl);
        resolve(image);
      };
      image.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error(`Failed to load image: ${file.name}`));
      };
      image.src = objectUrl;
    });
  }
}
