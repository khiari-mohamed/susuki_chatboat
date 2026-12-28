import { Controller, Post, UseInterceptors, UploadedFile, BadRequestException, Req, Body } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { VerificationService } from './verification.service';
import type { Request } from 'express';

@Controller('verification')
export class VerificationController {
  constructor(private readonly verificationService: VerificationService) {}

  @Post('upload')
  @UseInterceptors(FileInterceptor('file', {
    fileFilter: (req, file, cb) => {
      const validTypes = [
        'image/png', 'image/jpg', 'image/jpeg', 'image/webp', 'image/gif',
        'image/bmp', 'image/tiff', 'image/heic', 'image/heif',
        'application/pdf',
      ];
      
      if (validTypes.includes(file.mimetype)) {
        cb(null, true);
      } else {
        cb(new BadRequestException('Format non supporté. Utilisez PNG, JPG, JPEG, WEBP, GIF, BMP, TIFF, HEIC, ou PDF'), false);
      }
    },
    limits: {
      fileSize: 20 * 1024 * 1024, // 20MB max for high-quality scans
    },
  }))
  async verifyCarteGrise(@UploadedFile() file: any, @Req() req: Request) {
    if (!file) {
      throw new BadRequestException('Aucun fichier téléchargé');
    }

    // Additional validation
    if (file.size === 0) {
      throw new BadRequestException('Le fichier est vide');
    }

    // Check if file is corrupted by trying to read first few bytes
    if (file.buffer && file.buffer.length < 100) {
      throw new BadRequestException('Le fichier semble être corrompu');
    }
    
    // An image below this size is probably not legible enough for OCR.
    if (file.mimetype !== 'application/pdf' && file.size < 10 * 1024) {
      throw new BadRequestException('L\'image est trop petite. Utilisez une image de meilleure qualité.');
    }

    try {
      const userIp = req.ip || req.connection?.remoteAddress || 'unknown';
      const result = await this.verificationService.verifyDocument(file, userIp);
      return result;
    } catch (error) {
      console.error('Verification error:', error);
      throw new BadRequestException('Erreur lors de la vérification du document');
    }
  }

  @Post('vin')
  async verifyVin(@Body() body: { vin?: string; afterCard?: boolean }, @Req() req: Request) {
    const vin = typeof body?.vin === 'string' ? body.vin : '';
    return this.verificationService.verifyVin(vin, req.ip || req.socket?.remoteAddress || 'unknown', body?.afterCard === true);
  }
}
