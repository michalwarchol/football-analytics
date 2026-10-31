import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from "@nestjs/common";

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<{ status: (code: number) => { json: (body: unknown) => void } }>();
    const request = http.getRequest<{ url?: string }>();
    const status = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    const raw = exception instanceof HttpException ? exception.getResponse() : null;

    if (raw && typeof raw === "object" && "database" in raw) {
      response.status(status).json(raw);
      return;
    }

    const message = extractMessage(raw, exception);
    response.status(status).json({
      statusCode: status,
      error: HttpStatus[status] ?? "Error",
      message,
      timestamp: new Date().toISOString(),
      path: request.url ?? "",
    });
  }
}

function extractMessage(raw: unknown, exception: unknown): string | string[] {
  if (typeof raw === "string") {
    return raw;
  }
  if (raw && typeof raw === "object" && "message" in raw) {
    const message = (raw as { message: unknown }).message;
    if (typeof message === "string" || Array.isArray(message)) {
      return message as string | string[];
    }
  }
  if (exception instanceof Error && process.env.NODE_ENV !== "production") {
    return exception.message;
  }
  return "Internal server error";
}
