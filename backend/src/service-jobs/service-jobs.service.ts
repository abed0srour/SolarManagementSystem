import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { editedDate } from '../common/edited-date';
import { AuditService } from '../common/audit.service';
import { NumberingService } from '../common/numbering.service';
import type { ServiceJobDto, ServiceJobUpdateDto } from './service-jobs.controller';

@Injectable()
export class ServiceJobsService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private numbering: NumberingService,
  ) {}

  findAll(query: { status?: string; type?: string; clientId?: string; search?: string; page?: number; pageSize?: number }) {
    const where: Prisma.ServiceJobWhereInput = { deletedAt: null };
    if (query.status) where.status = query.status as any;
    if (query.type) where.type = query.type as any;
    if (query.clientId) where.clientId = query.clientId;
    if (query.search) {
      where.OR = [
        { number: { contains: query.search, mode: 'insensitive' } },
        { client: { name: { contains: query.search, mode: 'insensitive' } } },
        { technicianName: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    const page = Number(query.page) || 1;
    const pageSize = Math.min(Number(query.pageSize) || 25, 200);
    const totalPromise = this.prisma.serviceJob.count({ where });
    return this.prisma.serviceJob
      .findMany({ relationLoadStrategy: 'join',
        where,
        include: { client: { select: { id: true, name: true } }, salesOrder: { select: { id: true, number: true } } },
        orderBy: [{ scheduledDate: 'asc' }, { createdAt: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      })
      .then(async (items) => ({ items, total: await totalPromise, page, pageSize }));
  }

  async findOne(id: string) {
    const job = await this.prisma.serviceJob.findUnique({ relationLoadStrategy: 'join',
      where: { id },
      include: {
        client: { include: { addresses: true } },
        salesOrder: { select: { id: true, number: true } },
        createdBy: { select: { name: true } },
      },
    });
    if (!job) throw new NotFoundException('Service job not found');
    return job;
  }

  async create(userId: string, dto: ServiceJobDto) {
    const number = await this.numbering.next('JOB');
    const job = await this.prisma.serviceJob.create({
      data: {
        number,
        clientId: dto.clientId,
        salesOrderId: dto.salesOrderId,
        type: dto.type ?? 'INSTALLATION',
        technicianName: dto.technicianName,
        scheduledDate: dto.scheduledDate ? new Date(dto.scheduledDate) : undefined,
        notes: dto.notes,
        createdById: userId,
      },
    });
    await this.audit.log(userId, 'CREATE', 'ServiceJob', job.id, { number });
    return job;
  }

  async update(userId: string, id: string, dto: ServiceJobUpdateDto) {
    // Set when the job is first finished; editing a finished one keeps the date.
    const before = dto.status === 'COMPLETED' ? await this.prisma.serviceJob.findUnique({ where: { id }, select: { status: true } }) : null;
    const completing = Boolean(before) && before!.status !== 'COMPLETED';
    const job = await this.prisma.serviceJob.update({
      where: { id },
      data: {
        clientId: dto.clientId,
        salesOrderId: dto.salesOrderId,
        type: dto.type,
        status: dto.status,
        technicianName: dto.technicianName,
        scheduledDate: editedDate(dto.scheduledDate),
        notes: dto.notes,
        ...(completing ? { completedDate: new Date() } : {}),
      },
    });
    await this.audit.log(userId, 'UPDATE', 'ServiceJob', id, dto);
    return job;
  }
}
