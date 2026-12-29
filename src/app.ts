import { execFile, spawn } from 'child_process';
import readline from 'node:readline';
import path from 'path';
import * as fs from 'fs';
import { createHmac } from 'crypto';
import { file, fileStatusEnum } from './interfaces/file';
import { readFileSync } from 'fs';
import appConfig from './app-config.json';
import Logger from '@ptkdev/logger';
import { log } from './interfaces/log';

export class App {

    logger = new Logger();
    rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
    });

    heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    lastProgressAt: number = Date.now();
    currentFile: string = '';
    notifyWebhookUrl: string = process.env.MR_LATE_WEBHOOK_URL || (appConfig as any).notifyWebhookUrl || '';
    notifyWebhookSecret: string = process.env.MR_LATE_WEBHOOK_SECRET || (appConfig as any).notifyWebhookSecret || '';

    init() {

        const menuArray = [
            { option: '1', text: 'Generate log from app-config.json' },
            { option: '2', text: 'Run file recovery' },
        ];
        const menuOptionText = menuArray.map((menu) => {
            return `${menu.text}: [${menu.option}]`;
        }).join('\n');
        this.rl.question(menuOptionText, (option: String) => {
            switch (option) {
                case '1':
                    this.scanFiles(() => {
                        console.clear();
                        this.init();
                    });
                    break;
                case '2':
                    this.selectLog();
                    break;
                default:
                    this.logger.info("Invalid option");
            }
        });
    }

    getFileInfo(filePath: string): { formattedSize: string, fileSizeInBytes: number, createdDate: Date } | undefined {
        if (!fs.existsSync(filePath)) {
            this.logger.error(`File does not exist: ${filePath}`);
            return;
        }
        try {
            var stats = fs.statSync(filePath)
            var fileSizeInBytes = stats.size;
            var createdDate = stats.birthtime;
            const fileSizeInMB = fileSizeInBytes / (1024 * 1024);
            let formattedSize = '';
            if (fileSizeInMB >= 1024) {
                const fileSizeInGB = fileSizeInMB / 1024;
                formattedSize = `${fileSizeInGB.toFixed(2)}GB`;
            } else if (fileSizeInMB >= 1) {
                formattedSize = `${fileSizeInMB.toFixed(2)}MB`;
            } else {
                const fileSizeInKB = fileSizeInBytes / 1024;
                formattedSize = `${fileSizeInKB.toFixed(2)}KB`;
            }
            return { formattedSize, fileSizeInBytes, createdDate };
        }
        catch (e) {
            this.logger.error(`Error: ${e}`);
        }
    }

    updateCreatedDateOnLogs(log: log) {
        const files = log.files;
        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            if (!fs.existsSync(file.path)) {
                this.logger.error(`File does not exist: ${file.path}`);
                continue;
            }
            const stats = fs.statSync(file.path);
            file.createdDate = stats.birthtime;
        }
        return log;
    }

    scanFiles(onDone?: () => void) {
        const sourceFolder = appConfig.sourceFolder;

        if (sourceFolder === '' || !fs.existsSync(sourceFolder)) {
            this.logger.error(" Source folder does not exist, exiting. Please update app-config.json");
            onDone?.();
            return;
        }

        this.logger.warning(`👀 Scanning...`);
        execFile('find', [sourceFolder, '-type', 'f', '-print0'], {
            maxBuffer: appConfig.maxBufferSize
        }, (err, stdout) => {
            if (err) {
                this.logger.error(`Error: ${err}`);
                onDone?.();
                return;
            }

            let lines = stdout
                .split('\0')
                .filter((line: string) => line !== '' && !/\.(DS_Store|aae)$/i.test(line));

            const includeExtensions = ((appConfig as any).includeExtensions || [])
                .map((ext: string) => String(ext).toLowerCase().replace(/^\./, ''))
                .filter((ext: string) => ext !== '');
            if (includeExtensions.length > 0) {
                lines = lines.filter((line: string) => includeExtensions.includes(path.extname(line).toLowerCase().slice(1)));
            }

            var files: file[] = [];

            files = lines.map((line) => {
                const fileInfo = this.getFileInfo(line);
                const file: file = {
                    name: path.basename(line),
                    createdDate: fileInfo?.createdDate,
                    size: fileInfo?.formattedSize || 'NAN',
                    sizeInBytes: fileInfo?.fileSizeInBytes || 0,
                    path: line,
                    fileStatus: fileStatusEnum.NOT_STARTED,
                };
                return file;
            }).sort((a, b) => a.sizeInBytes - b.sizeInBytes);

            const totalSize = (files.reduce((acc, file) => acc + file.sizeInBytes, 0) / (1024 * 1024 * 1024)).toFixed(2) + "GB"
            const totalFiles = files.length;

            console.table({
                sourceFolder,
                totalFiles,
                totalSize
            });

            const logsFolder = appConfig.logsFolder;

            if (!fs.existsSync(logsFolder)) {
                fs.mkdirSync(logsFolder, { recursive: true });
            }

            const fileName = Date.now() + '.json';

            let logData = {
                name: fileName,
                totalSize,
                totalFiles,
                files,
            }

            logData = this.excludeOlderFileFromGivenDate(logData);
            logData = this.sortFileFromLatestToOldest(logData);
            logData = this.sortFileFromSmallToLarge(logData);

            // recompute totals after the date filter so the log header matches the files list
            logData.totalFiles = logData.files.length;
            logData.totalSize = (logData.files.reduce((acc, f) => acc + f.sizeInBytes, 0) / (1024 * 1024 * 1024)).toFixed(2) + "GB";

            this.logger.warning("⏳ Writing logs to file...");
            fs.writeFileSync(path.join(logsFolder, fileName), JSON.stringify(logData, null, 2));
            this.logger.info("✅ Log file written successfully");
            onDone?.();
        });
    }

    getBwLimit(file: file): number {
        if (appConfig.maxBwLimit <= 0) {
            return 0; // unlimited
        }
        if (file.sizeInBytes < 1024 * 1024) {
            return 0; // tiny files: no point throttling
        }
        if (file.sizeInBytes < 1024 * 1024 * 1024) {
            return Math.round(appConfig.maxBwLimit * 1.5);
        }
        return appConfig.maxBwLimit;
    }

    listAllLogs() {
        const logsFolder = appConfig.logsFolder;
        if (!fs.existsSync(logsFolder)) {
            this.logger.warning("No logs folder yet. Choose option [1] to generate one.");
            return [];
        }
        const files = fs.readdirSync(logsFolder).filter((f: string) => f.endsWith('.json'));
        console.table(files);
        return files;
    }

    getLogStats(log: log) {
        console.clear();
        const logFiles = log.files;
        let totalFiles = 0;
        let completedFiles = 0;
        let notStartedFiles = 0;
        let totalSize = 0;
        let completedSize = 0;
        let notStartedSize = 0;
        let errorRate = 0;
        let skippedFiles = 0;

        for (let i = 0; i < logFiles.length; i++) {
            const file = logFiles[i];
            totalFiles++;
            totalSize += file.sizeInBytes;

            if (file.fileStatus === fileStatusEnum.COMPLETED) {
                completedFiles++;
                completedSize += file.sizeInBytes;
            } else if (file.fileStatus === fileStatusEnum.NOT_STARTED) {
                notStartedFiles++;
                notStartedSize += file.sizeInBytes;
            } else if (file.fileStatus === fileStatusEnum.ERROR) {
                errorRate++;
            } else if (file.fileStatus === fileStatusEnum.SKIPPED) {
                skippedFiles++;
            }
        }

        const completedSizeInGB = (completedSize / (1024 * 1024 * 1024)).toFixed(2) + "GB";
        const notStartedSizeInGB = (notStartedSize / (1024 * 1024 * 1024)).toFixed(2) + "GB";
        const recoverPercentage = (totalFiles > 0 ? ((completedFiles / totalFiles) * 100).toFixed(2) : '0.00') + "%";
        const totalSizeInGB = (totalSize / (1024 * 1024 * 1024)).toFixed(2) + "GB";
        const errorRatePercentage = (totalFiles > 0 ? ((errorRate / totalFiles) * 100).toFixed(2) : '0.00') + "%";

        return {
            recoverPercentage,
            errorRatePercentage,
            skippedFiles,
            totalFiles,
            completedFiles,
            notStartedFiles,
            totalSize: totalSizeInGB,
            completedSize: completedSizeInGB,
            notStartedSize: notStartedSizeInGB,
        };
    }

    formatDuration(seconds: number): string {
        if (!isFinite(seconds) || seconds <= 0) {
            return '0s';
        }
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = Math.floor(seconds % 60);
        const parts: string[] = [];
        if (h > 0) parts.push(`${h}h`);
        if (m > 0) parts.push(`${m}m`);
        parts.push(`${s}s`);
        return parts.join(' ');
    }

    getRemainingBytes(log: log): number {
        return log.files.reduce((acc, file) => {
            if (file.fileStatus === fileStatusEnum.NOT_STARTED || file.fileStatus === fileStatusEnum.IN_PROGRESS || file.fileStatus === fileStatusEnum.ERROR || file.fileStatus === fileStatusEnum.NOT_FOUND) {
                return acc + file.sizeInBytes;
            }
            return acc;
        }, 0);
    }

    estimateTimeByBwLimit(log: log): number {
        const remaining = this.getRemainingBytes(log);
        if (appConfig.maxBwLimit <= 0) {
            return 0;
        }
        return remaining / (appConfig.maxBwLimit * 1024);
    }

    getEta(log: log, startedAtMs: number) {
        const elapsedSeconds = Math.max(0, (Date.now() - startedAtMs) / 1000);
        const remainingBytes = this.getRemainingBytes(log);
        const doneBytes = log.files.reduce((acc, file) => {
            return file.fileStatus === fileStatusEnum.COMPLETED ? acc + file.sizeInBytes : acc;
        }, 0);
        const speedBps = elapsedSeconds > 0 ? doneBytes / elapsedSeconds : 0;
        const etaSeconds = speedBps > 0 ? remainingBytes / speedBps : 0;
        return {
            elapsed: this.formatDuration(elapsedSeconds),
            speed: speedBps > 0 ? `${(speedBps / 1024 / 1024).toFixed(2)}MB/s` : 'N/A',
            remaining: `${(remainingBytes / 1024 / 1024 / 1024).toFixed(2)}GB`,
            eta: speedBps > 0 ? this.formatDuration(etaSeconds) : 'N/A',
        };
    }

    heartbeatPath(): string {
        return path.join(appConfig.logsFolder, 'heartbeat.json');
    }

    writeHeartbeat(log?: log, extra: any = {}) {
        try {
            const data: any = {
                timestamp: new Date().toISOString(),
                pid: process.pid,
                currentFile: this.currentFile,
                lastProgressAt: new Date(this.lastProgressAt).toISOString(),
            };
            if (log) {
                const files = log.files;
                data.completedFiles = files.filter(f => f.fileStatus === fileStatusEnum.COMPLETED).length;
                data.totalFiles = files.length;
                data.doneBytes = files.reduce((acc, f) => f.fileStatus === fileStatusEnum.COMPLETED ? acc + f.sizeInBytes : acc, 0);
                data.totalBytes = files.reduce((acc, f) => acc + f.sizeInBytes, 0);
            }
            Object.assign(data, extra);
            fs.mkdirSync(appConfig.logsFolder, { recursive: true });
            fs.writeFileSync(this.heartbeatPath(), JSON.stringify(data, null, 2));
        } catch (e) {
            // heartbeat failure must never stop the copy
        }
    }

    startHeartbeat(log: log) {
        this.stopHeartbeat();
        const interval = ((appConfig as any).heartbeatIntervalSec || 10) * 1000;
        this.writeHeartbeat(log);
        this.heartbeatTimer = setInterval(() => this.writeHeartbeat(log), interval);
    }

    stopHeartbeat() {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
    }

    webhookSignature(body: string): string {
        return 'sha256=' + createHmac('sha256', this.notifyWebhookSecret).update(body).digest('hex');
    }

    async notifyWebhook(message: string) {
        if (!this.notifyWebhookUrl) {
            return;
        }
        try {
            const body = JSON.stringify({ message });
            const headers: Record<string, string> = { 'Content-Type': 'application/json' };
            if (this.notifyWebhookSecret) {
                headers['X-Hub-Signature-256'] = this.webhookSignature(body);
            }
            const fetchFn: any = (globalThis as any).fetch;
            if (!fetchFn) {
                this.logger.warning('No global fetch; skipping webhook');
                return;
            }
            const res = await fetchFn(this.notifyWebhookUrl, { method: 'POST', headers, body });
            this.logger.info(`📨 Webhook -> ${res.status}`);
        } catch (error: any) {
            this.logger.error(`Webhook failed: ${error?.message || error}`);
        }
    }

    macNotification(title: string, message: string) {
        if (process.platform !== 'darwin') return;
        try {
            const esc = (s: string) => s.replace(/["\\]/g, '\\$&');
            execFile('osascript', ['-e', `display notification "${esc(message)}" with title "${esc(title)}" sound name "Basso"`], () => {});
        } catch (e) {
            // ignore
        }
    }

    async alertStall(file: file, stalledForSec: number) {
        const message = `🚨 mr_late STALLED on ${file.name} for ${stalledForSec}s (${file.path})`;
        this.logger.error(message);
        this.writeHeartbeat(undefined, { stalled: true, stalledForSec, currentFile: file.name });
        this.macNotification('mr_late stalled', `${file.name} - no progress for ${stalledForSec}s`);
        await this.notifyWebhook(message);
    }

    async waitForVolume(log?: log): Promise<boolean> {
        const waitSec = (appConfig as any).waitForVolumeSec ?? 600;
        this.logger.error("🧨 Source folder does not exist");
        if (waitSec <= 0) {
            return false;
        }
        this.logger.warning(`⏸️ Waiting up to ${waitSec}s for the volume to come back... (re-plug it if needed)`);
        this.writeHeartbeat(log, { waitingForVolume: true });
        await this.notifyWebhook(`⏸️ mr_late: source volume disappeared, waiting up to ${waitSec}s for it to return`);
        const deadline = Date.now() + waitSec * 1000;
        while (Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 5000));
            if (fs.existsSync(appConfig.sourceFolder)) {
                this.logger.info("✅ Source volume is back, resuming...");
                await this.notifyWebhook("▶️ mr_late: source volume is back, resuming");
                return true;
            }
        }
        this.logger.error("🧨 Source volume did not come back in time, exiting...");
        return false;
    }

    scanForDuplicateFiles(log: log) {
        this.logger.warning("👀 Scanning for duplicate files...");
        const files = log.files;
        const duplicateFiles = files.filter((file, index) => {
            return files.findIndex(f => f.name === file.name) !== index;
        });

        if (duplicateFiles.length === 0) {
            this.logger.info("✅ No duplicate files found");
            return;
        }
        console.table(duplicateFiles);
    }

    backupLog(log: log) {
        const logFilePath = `${appConfig.logsFolder}/${log.name}`;
        const backupFilePath = `${logFilePath}.bak`;
        fs.copyFileSync(logFilePath, backupFilePath);
    }

    saveLog(log: log) {
        const logsFolder = appConfig.logsFolder;
        const logData = {
            name: log.name,
            totalSize: log.totalSize,
            totalFiles: log.files.length,
            files: log.files
        }
        fs.writeFileSync(`${logsFolder}/${log.name}`, JSON.stringify(logData, null, 2));
    }

    selectLog() {
        const files = this.listAllLogs();
        if (!files || files.length === 0) {
            this.rl.close();
            return;
        }
        this.rl.question('Select log [index]: ', (logFileIndex: string) => {
            const logsFolder = appConfig.logsFolder;
            const index = Number(logFileIndex);

            if (!Number.isInteger(index) || index < 0 || index >= files.length) {
                this.logger.error("Invalid log index, enter a valid index");
                this.selectLog();
                return;
            }

            const logFile = files[index];
            let logData: log;
            try {
                logData = JSON.parse(readFileSync(path.join(logsFolder, logFile), 'utf-8')) as log;
            } catch (error) {
                this.logger.error(`Failed to read log file: ${logFile}`);
                this.selectLog();
                return;
            }
            console.table(this.getLogStats(logData));
            this.recoveryConfirmation(logData);
        });

    }

    recoveryConfirmation(log: log) {
        this.rl.question('Do you want to continue with recovery? [Y/N]: ', (answer: string) => {
            if (answer.toUpperCase() === 'Y') {
                this.recoverAllFiles(log);
            } else {
                this.rl.close();
            }
        });
    }

    async recoverAllFiles(log: log) {
        const files = log.files;
        const startedAt = Date.now();
        this.startHeartbeat(log);

        if (this.notifyWebhookUrl) {
            this.logger.info(`Webhook notifications -> ${this.notifyWebhookUrl}`);
        } else {
            this.logger.warning('Webhook not configured (notifyWebhookUrl empty): no completion/stall notifications will be sent');
        }

        const signalHandler = async (sig: string) => {
            this.logger.warning(`⏹️ Interrupted (${sig})`);
            this.stopHeartbeat();
            this.writeHeartbeat(log, { interrupted: true });
            await this.notifyWebhook(`⏹️ mr_late interrupted (${sig}) after ${this.getLogStats(log).completedFiles}/${log.files.length} files`);
            process.exit(130);
        };
        process.once('SIGINT', () => signalHandler('SIGINT'));
        process.once('SIGTERM', () => signalHandler('SIGTERM'));
        if (this.rl) {
            this.rl.once('SIGINT', () => signalHandler('SIGINT'));
        }

        const initialEta = this.estimateTimeByBwLimit(log);
        if (appConfig.maxBwLimit > 0) {
            this.logger.info(`⏱️ Estimated time to finish: ${this.formatDuration(initialEta)} (${(this.getRemainingBytes(log) / 1024 / 1024 / 1024).toFixed(2)}GB at ${appConfig.maxBwLimit}KB/s)`);
        } else {
            this.logger.info(`⏱️ No bandwidth limit (maxBwLimit=0); ${(this.getRemainingBytes(log) / 1024 / 1024 / 1024).toFixed(2)}GB remaining`);
        }

        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            if (file.fileStatus === fileStatusEnum.NOT_STARTED || file.fileStatus === fileStatusEnum.IN_PROGRESS || file.fileStatus === fileStatusEnum.ERROR || file.fileStatus === fileStatusEnum.NOT_FOUND) {

                const maxAttempts = (appConfig as any).maxAttempts ?? 2;
                file.attempts = (file.attempts || 0) + 1;
                if (file.attempts > maxAttempts) {
                    file.fileStatus = fileStatusEnum.SKIPPED;
                    this.saveLog(log);
                    console.table({ ...this.getLogStats(log), ...this.getEta(log, startedAt) });
                    continue;
                }

                try {
                    file.fileStatus = fileStatusEnum.IN_PROGRESS;
                    await this.recoverFile(file);
                    // check if source folder still exists before continuing
                    this.saveLog(log);
                } catch (error) {
                    this.saveLog(log);
                    this.logger.error(`🧨 Error recovering file: ${file.name}`);
                }

                console.table({ ...this.getLogStats(log), ...this.getEta(log, startedAt) });

                if (!fs.existsSync(appConfig.sourceFolder)) {
                    const back = await this.waitForVolume(log);
                    if (!back) {
                        break;
                    }
                    // volume returned: retry this file from the start
                    file.fileStatus = fileStatusEnum.NOT_STARTED;
                    i--;
                    continue;
                }

                if (appConfig.delayBetweenCopies > 0) {
                    this.logger.info(`😴 Delaying for ${appConfig.delayBetweenCopies}ms`);
                    await new Promise(resolve => setTimeout(resolve, appConfig.delayBetweenCopies));
                }
            }
        }
        const elapsed = this.formatDuration((Date.now() - startedAt) / 1000);
        this.stopHeartbeat();
        this.writeHeartbeat(log, { finished: true });
        this.logger.info(`✅ Recovery completed in ${elapsed}`);
        const finalStats: any = this.getLogStats(log);
        await this.notifyWebhook(`✅ mr_late finished: ${finalStats.completedFiles}/${finalStats.totalFiles} files, ${finalStats.completedSize} in ${elapsed} (skipped ${finalStats.skippedFiles ?? 0})`);
        this.rl.close();
    }

    sortFileFromLatestToOldest(log: log) {
        const files = log.files;
        const sortedFiles = files.sort((a, b) => {
            if (a.createdDate && b.createdDate) {
                return new Date(a.createdDate).getTime() - new Date(b.createdDate).getTime();
            }
            return 0;
        });
        log.files = sortedFiles.reverse();
        return log;
    }

    excludeOlderFileFromGivenDate(log: log) {
        if (!appConfig.grabFileFromThisDate) {
            return log;
        }
        const date = new Date(appConfig.grabFileFromThisDate);
        if (isNaN(date.getTime())) {
            this.logger.warning(`Invalid grabFileFromThisDate: ${appConfig.grabFileFromThisDate}, skipping date filter`);
            return log;
        }
        const files = log.files;
        const filteredFiles = files.filter((file) => {
            if (file.createdDate) {
                return new Date(file.createdDate).getTime() >= date.getTime();
            }
            return false;
        });
        log.files = filteredFiles;
        return log;
    }

    sortFileFromSmallToLarge(log: log) {
        const files = log.files;
        const sortedFiles = files.sort((a, b) => a.sizeInBytes - b.sizeInBytes);
        log.files = sortedFiles
        return log;
    }


    isPathInside(filePath: string, folder: string): boolean {
        const resolvedFolder = path.resolve(folder);
        const resolvedFile = path.resolve(filePath);
        return resolvedFile === resolvedFolder || resolvedFile.startsWith(resolvedFolder + path.sep);
    }

    recoverFile(file: file): Promise<file> {
        return new Promise((resolve, reject) => {
            if (!fs.existsSync(file.path)) {
                this.logger.error("File does not exist, skipping...");
                file.fileStatus = fileStatusEnum.NOT_FOUND;
                reject(file);
                return;
            }

            if (!this.isPathInside(file.path, appConfig.sourceFolder)) {
                this.logger.error(`Refusing to copy file outside source folder: ${file.path}`);
                file.fileStatus = fileStatusEnum.ERROR;
                file.note = 'file path outside sourceFolder';
                reject(file);
                return;
            }

            const destinationFolder = appConfig.destinationFolder;
            const relativePath = path.relative(path.resolve(appConfig.sourceFolder), path.resolve(file.path));
            const destinationPath = path.join(destinationFolder, relativePath);

            this.logger.info(`Copying ${file.size} file: ${file.path} to ${destinationPath}`);

            if (!fs.existsSync(path.dirname(destinationPath))) {
                this.logger.info("Destination folder does not exist, creating it...");
                fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
            }

            const bwLimit = this.getBwLimit(file);
            const args = ['--times', '--inplace'];
            if (process.stdout.isTTY) {
                args.push('--progress');
            }
            if (bwLimit > 0) {
                args.push(`--bwlimit=${bwLimit}`);
            }
            args.push('--', file.path, destinationPath);

            const rsyncProcess = spawn('/usr/bin/rsync', args);
            this.currentFile = file.name;
            this.lastProgressAt = Date.now();

            let lastSize = 0;
            let stallReported = false;
            const stallTimeoutMs = ((appConfig as any).stallTimeoutSec || 120) * 1000;
            const stallMonitor = setInterval(() => {
                try {
                    if (fs.existsSync(destinationPath)) {
                        const st = fs.statSync(destinationPath);
                        if (st.size !== lastSize) {
                            lastSize = st.size;
                            this.lastProgressAt = Date.now();
                        }
                    }
                } catch (e) {
                    // ignore stat errors
                }
                const stalledMs = Date.now() - this.lastProgressAt;
                if (!stallReported && stalledMs > stallTimeoutMs) {
                    stallReported = true;
                    this.alertStall(file, Math.round(stalledMs / 1000)).catch(() => {});
                    try { rsyncProcess.kill('SIGTERM'); } catch (e) { /* ignore */ }
                    const hardKill = setTimeout(() => { try { rsyncProcess.kill('SIGKILL'); } catch (e) { /* ignore */ } }, 15000);
                    if (typeof (hardKill as any).unref === 'function') { (hardKill as any).unref(); }
                }
            }, 5000);
            if (typeof (stallMonitor as any).unref === 'function') { (stallMonitor as any).unref(); }

            rsyncProcess.stdout.on('data', (data) => {
                this.lastProgressAt = Date.now();
                this.logger.info(`🎲 ${data}`);
            });

            let stderrText = '';
            rsyncProcess.stderr.on('data', (data) => {
                stderrText += data.toString();
                this.logger.warning(`stderr: ${data}`);
            });

            rsyncProcess.on('error', (error: Error) => {
                clearInterval(stallMonitor);
                this.logger.error(`Failed to start rsync: ${error.message}`);
                file.fileStatus = fileStatusEnum.ERROR;
                file.note = error.message;
                reject(file);
            });

            // Handle process exit
            rsyncProcess.on('close', (code: number | null, signal: string | null) => {
                clearInterval(stallMonitor);
                this.logger.info(`✅ rsync process exited with code ${code}${signal ? ` signal ${signal}` : ''}`);
                if (code === 0) {
                    this.logger.info(`💰 File copied successfully: ${file.name}`);
                    file.fileStatus = fileStatusEnum.COMPLETED;
                    resolve(file);
                } else {
                    file.fileStatus = fileStatusEnum.ERROR;
                    if (stallReported) {
                        file.note = 'stalled';
                    } else if (stderrText.trim()) {
                        file.note = stderrText.trim().slice(0, 1000);
                    }
                    reject(file);
                }
            });

        });

    }

}