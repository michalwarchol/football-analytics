import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import { Observable, tap } from "rxjs";

@Injectable()
export class RequestLoggingInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<{ method?: string; url?: string }>();
    const response = http.getResponse<{ statusCode?: number; headersSent?: boolean }>();
    const started = Date.now();
    return next.handle().pipe(
      tap({
        next: () => this.write("info", request, response.statusCode ?? 200, started),
        error: () =>
          this.write(
            "error",
            request,
            response.headersSent ? (response.statusCode ?? 500) : 500,
            started,
          ),
      }),
    );
  }

  private write(
    level: string,
    request: { method?: string; url?: string },
    statusCode: number,
    started: number,
  ): void {
    console.log(
      JSON.stringify({
        level,
        time: new Date().toISOString(),
        method: request.method,
        path: request.url,
        statusCode,
        durationMs: Date.now() - started,
      }),
    );
  }
}
